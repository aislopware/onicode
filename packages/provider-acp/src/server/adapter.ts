// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 hashing of ACP transcript lines and cache keys
import * as NodeCrypto from "node:crypto";

import {
  type ChatAttachment,
  type MessageId,
  type ModelSelection,
  type NodeId,
  NonNegativeInt,
  type PlanId,
  type RunId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderFailureClass,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type OrchestrationV2WebSearchResult,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderApprovalPushHooks,
  type CodeModeCard,
  ExecId,
  RUN_CODE_TOOL_NAME,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderDriverKind,
  type ProviderRequestKind,
  type ProviderThreadId,
  type ProviderUserInputAnswers,
  type RuntimeMode,
  type RuntimeRequestId,
  type ThreadTokenUsageSnapshot,
  type ThreadId,
  type TurnItemId,
  isRuntimeModeAbove,
  parseGoalCommand,
  type TurnTokenUsage,
} from "@onicode/contracts";
import { formatCorruptedImageNote, validateImageBytes } from "@onicode/shared/imageValidation";
import { AgentScope, AgentScopeThreadId } from "@onicode/shared/AgentScope";
import { parseGrepOutput } from "@onicode/shared/grepOutput";
import * as HostProcess from "@onicode/shared/HostProcess";
import { HTML_RENDER_TOOL_NAME } from "@onicode/shared/htmlRender";
import { modelSelectionsEqual, trimMessageText } from "@onicode/shared/model";
import { looksLikeInterimNarration } from "@onicode/shared/orchestrationV2Timeline";
import { type SelfInvocation, selfInvocationArgs } from "@onicode/shared/nodeRuntime";
import { resolveOniMcpToolId } from "@onicode/shared/oniMcpToolPresentation";
import {
  compactDynamicToolOutput,
  compactOniMcpToolOutput,
  htmlRenderFromToolItem,
  mcpToolResultOutput,
  omitToolOutputImageData,
  readRunCodeEnvelope,
  runCodeItemOutput,
  runCodeItemStatus,
  type RunCodeItemStatus,
  toolOutputImages,
} from "@onicode/shared/toolOutput";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  commandDescription,
  formatReadToolLabel,
  formatSearchToolLabel,
  searchToolLabelParts,
} from "@onicode/shared/toolActivity";
import { viewedImagePreviewPath } from "@onicode/shared/mediaPreview";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import { offerablePromptSuggestion } from "@onicode/provider-core/server/promptSuggestion";
import { makeAcpMcpOverAcpBridge, type AcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";
import { mcpToolPresentation } from "@onicode/provider-core/server/mcpToolPresentation";
import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as McpProviderSession from "@onicode/provider-core/server/mcpSession";
import {
  applyAcpAgentTerminalUpdate,
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  acpContentBlockDisplayText,
  embeddedTerminalIdsFromSessionUpdate,
  extractMcpToolCallIdentity,
  isOnicodeRunCodeRequest,
  findModelConfigOption,
  makeAcpUnreadToolCalls,
  mergeToolCallState,
  parsePermissionRequest,
  parseSessionUpdateEvent,
  sessionUpdateIsReplay,
  toolCallVisibleOutputChanged,
  unreadToolCallUpdate,
  withTrackedChangedPaths,
  withUnknownChangedPaths,
  withTrackedPermissionToolCall,
  type AcpPermissionRequest,
  type AcpPlanUpdate,
  type AcpAgentTerminalState,
  type AcpSessionModeState,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import {
  acpClientExecuteDisposition,
  acpMcpToolApprovalElicitationDisposition,
  acpChangedPathsOfToolCall,
  acpPermissionDisposition,
  mergeAcpChangedPaths,
  type AcpPermissionDisposition,
  makeAcpClientPolicyGrants,
  unknownRecord,
} from "./clientPolicy.ts";
import {
  parseElicitationForm,
  withOptionalChoices,
  type ElicitationQuestionForm,
} from "./elicitationForm.ts";
import {
  makeAcpClientTerminals,
  resolveEmbeddedTerminalContent,
  type AcpClientTerminals,
} from "./clientTerminals.ts";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_LITERAL_EMPTY_OPTION_VALUE,
  acpChoiceId,
  ACP_SESSION_MODE_OPTION_ID,
  flattenSelectChoices,
} from "./sessionConfig.ts";
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import {
  hasDeviceAccess,
  oniAcpPromptWithInstructions,
  type OniAcpInstructionState,
} from "@onicode/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@onicode/provider-core/server/runtimeInstructions";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import type * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import {
  type BackgroundWork,
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@onicode/provider-core/server/notification";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@onicode/provider-core/server/failure";
import { acpSelectionTransition } from "@onicode/provider-core/server/selectionTransition";
import {
  hasWavHeader,
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@onicode/provider-core/server/attachmentPrompt";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@onicode/provider-core/server/subagentProjection";
import { appContextToSend } from "@onicode/provider-core/server/appContextPrefix";
import { renderExternalContextBlocks } from "@onicode/provider-core/server/externalContext";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";

export const ACP_PROTOCOL = "acp.ndjson-jsonrpc" as const;

// Grok summaries can trail hydrated tools by over two seconds; shorter waits split the wake.
const ACP_DEFERRED_FINALIZE_DEBOUNCE: Duration.Input = "3000 millis";
// A model can stay silent this long before the first token of a reply the agent started itself.
const ACP_OPEN_REPLY_QUIET_LIMIT: Duration.Input = "2 minutes";
// An agent shutting down can answer its prompt `cancelled` just before its process exits.
const ACP_UNREQUESTED_CANCEL_EXIT_GRACE: Duration.Input = "3 seconds";
const ACP_BUSY_PROMPT_RETRY_INTERVAL: Duration.Input = "1 second";
// Agents such as omp advertise a loaded session's commands shortly after answering session/load.
const ACP_LOADED_COMMANDS_WAIT: Duration.Input = "2 seconds";
// Context use only grows within a session, so a drop past this share of it is a compaction.
const ACP_COMPACTION_USAGE_DROP = 0.7;
const ACP_PROMPT_INACTIVITY_SLICE_MILLIS = 60_000;
const ACP_HOST_SLEEP_TOLERANCE_MILLIS = 10_000;

// pi-agent-core agents (oh-my-pi) end a turn while background work runs and reject
// prompts until it finishes; the prompt is resent rather than failing the turn.
function isAgentBusyPromptError(error: EffectAcpErrors.AcpError): boolean {
  return (
    error._tag === "AcpRequestError" && error.errorMessage.startsWith("Agent is already processing")
  );
}

type AcpAppContextEntry = NonNullable<
  ProviderAdapter.ProviderAdapterTurnInput["appContext"]
>[number];

function unsentAcpAppContext(
  appContext: ProviderAdapter.ProviderAdapterTurnInput["appContext"],
  seen: ReadonlyMap<string, string> | undefined,
  isNativeSlashCommand: boolean,
): ReadonlyArray<AcpAppContextEntry> {
  if (isNativeSlashCommand || appContext === undefined || appContext.length === 0) return [];
  return appContext.filter((entry) => appContextToSend(entry, seen?.get(entry.key)) !== undefined);
}

/**
 * The blocks for `unsentAcpAppContext`'s entries, each whole or as its changed lines. Lines
 * change only against the delivered copy: an offer still in flight may be discarded. Entries whose
 * key is listed in `trustedKeys` are Onicode-authored instructions and render verbatim (unwrapped,
 * unescaped); all other entries are fenced via `renderExternalContextBlocks`.
 */
function renderAcpAppContext(
  entries: ReadonlyArray<AcpAppContextEntry>,
  seen: ReadonlyMap<string, string> | undefined,
  delivered: ReadonlyMap<string, string> | undefined,
  trustedKeys?: ReadonlySet<string>,
): ReadonlyArray<string> {
  const resolved = entries.map((entry) => {
    const committed = delivered?.get(entry.key);
    if (seen?.get(entry.key) !== committed) return entry;
    return appContextToSend(entry, committed) ?? entry;
  });
  if (trustedKeys === undefined || trustedKeys.size === 0) {
    return renderExternalContextBlocks(resolved);
  }
  const blocks: Array<string> = [];
  const external: Array<AcpAppContextEntry> = [];
  const flushExternal = () => {
    if (external.length === 0) return;
    blocks.push(...renderExternalContextBlocks(external));
    external.length = 0;
  };
  for (const entry of resolved) {
    if (trustedKeys.has(entry.key)) {
      flushExternal();
      blocks.push(entry.text);
    } else {
      external.push(entry);
    }
  }
  flushExternal();
  return blocks;
}

// A reloaded session's record keeps digests: a note can be 25 KB, and the record crosses the wire.
const acpDeliveryDigest = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("base64url");

// The rendered text, not just the state: a new Onicode version's instructions must go again.
const acpInstructionStateDigest = (state: OniAcpInstructionState) =>
  acpDeliveryDigest(oniAcpPromptWithInstructions({ prompt: "", state }));

function mergeAcpAppContext(
  base: ReadonlyMap<string, string> | undefined,
  entries: ReadonlyArray<AcpAppContextEntry>,
): ReadonlyMap<string, string> {
  const merged = new Map(base);
  for (const entry of entries) {
    merged.set(entry.key, entry.text);
  }
  return merged;
}

function sendPromptWhenIdle<A>(
  turn: { readonly interrupted: boolean; readonly finalized: boolean },
  prompt: () => Effect.Effect<A, EffectAcpErrors.AcpError>,
  superseded: () => boolean = () => false,
): Effect.Effect<A, EffectAcpErrors.AcpError> {
  // A Stop or a prompt-steer can land during the wait, so both are rechecked before each resend.
  const stopped = () => turn.interrupted || turn.finalized || superseded();
  return prompt().pipe(
    Effect.catchIf(
      (error) => isAgentBusyPromptError(error) && !stopped(),
      (error) =>
        Effect.sleep(ACP_BUSY_PROMPT_RETRY_INTERVAL).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              stopped() ? Effect.fail(error) : sendPromptWhenIdle(turn, prompt, superseded),
            ),
          ),
        ),
    ),
  );
}

/**
 * Emit first chunks and segment-close events immediately; coalesce later chunks into full-text snapshots.
 * This avoids quadratic output; scheduled flushes can run late under host load.
 */
const ACP_TEXT_FLUSH_INTERVAL: Duration.Input = "50 millis";
// Subagent messages are stored as finished, so they skip the server's paragraph
// throttle and every snapshot is persisted. Match that throttle's 400 ms cadence.
const ACP_SUBAGENT_TEXT_FLUSH_INTERVAL: Duration.Input = "400 millis";

// Output of the running prompt. Session metadata and unknown updates do not reset its timeout.
const ACP_PROMPT_ACTIVITY_UPDATES: ReadonlySet<string> = new Set([
  "agent_message",
  "agent_message_chunk",
  "agent_thought",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk",
  "terminal_output_chunk",
  "terminal_update",
  "plan",
  "plan_update",
  "plan_removed",
  "compaction_update",
  "compaction_summary_chunk",
]);

/** How Onicode's own MCP server reaches the agent: in the session's server list, or a profile plugin. */
export type AcpOnicodeDelivery = "session" | "plugin";

export interface AcpAdapterRuntimeInput {
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly extraRoots?: ReadonlyArray<string>;
  readonly mcpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly processEnvironment?: NodeJS.ProcessEnv;
  /** The MCP credential `processEnvironment` carries, and what it may reach. */
  readonly mcpProviderSessionId?: string;
  readonly mcpCapabilities?: ReadonlySet<string>;
  readonly onicodeDelivery?: AcpOnicodeDelivery;
  readonly resumeSessionId?: string;
  readonly onSessionResume?: Effect.Effect<void>;
  readonly interruptPromptOnCancel?: boolean;
  readonly sessionMeta?: NonNullable<AcpSessionRuntime.AcpSessionRuntimeOptions["sessionMeta"]>;
  readonly clientCapabilities: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly clientInfo: AcpSessionRuntime.AcpSessionRuntimeOptions["clientInfo"];
  readonly requestLogger?: NonNullable<AcpSessionRuntime.AcpSessionRuntimeOptions["requestLogger"]>;
  readonly protocolLogging: NonNullable<
    AcpSessionRuntime.AcpSessionRuntimeOptions["protocolLogging"]
  >;
  readonly onTermination: NonNullable<AcpSessionRuntime.AcpSessionRuntimeOptions["onTermination"]>;
  readonly onOutgoingResponseFailure?: AcpSessionRuntime.AcpSessionRuntimeOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: AcpSessionRuntime.AcpSessionRuntimeOptions["onOutgoingResponse"];
  readonly onIncomingRequest?: AcpSessionRuntime.AcpSessionRuntimeOptions["onIncomingRequest"];
  readonly onUndecodableNotification?: AcpSessionRuntime.AcpSessionRuntimeOptions["onUndecodableNotification"];
}

export type AcpAdapterNativeLogging = Pick<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "requestLogger" | "protocolLogging"
>;

export interface AcpAdapterUserInputRequest {
  readonly nativeItemId: string;
  readonly nativeRequestId: string;
  readonly sessionId?: string;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}

export interface AcpAdapterExtensionContext {
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly reportProviderRetry: (input: {
    readonly sessionId: string;
    readonly failure: OrchestrationV2ProviderFailure;
  }) => Effect.Effect<void>;
  readonly finishSubagent: (notice: {
    readonly sessionId: string;
    readonly childSessionId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly result: string | null;
  }) => Effect.Effect<void>;
  readonly applyBackgroundTaskMutation: (mutation: {
    readonly sessionId: string;
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
    readonly output?: string;
    readonly report?: BackgroundWork;
  }) => Effect.Effect<void>;
  /** For compactions reported outside ACP `compaction_update`. */
  readonly markSessionCompacted: (sessionId: string) => Effect.Effect<void>;
  /**
   * For agents that hold `session/prompt` past their foreground work on ACP v1. An idle settles
   * the run only after a `running` report during it, so an earlier prompt's idle cannot.
   */
  readonly reportForegroundWork: (notice: {
    readonly sessionId: string;
    readonly state: "running" | "idle";
  }) => Effect.Effect<void>;
  readonly requestUserInput: (
    input: AcpAdapterUserInputRequest,
    requestContext: EffectAcpProtocol.AcpRequestContext,
  ) => Effect.Effect<
    {
      readonly acknowledgeNativeResponse: Effect.Effect<void, EffectAcpErrors.AcpError>;
      readonly answers: ProviderUserInputAnswers | null;
    },
    EffectAcpErrors.AcpError
  >;
  readonly captureProposedPlan: (input: { readonly planMarkdown: string }) => Effect.Effect<void>;
  readonly lastProposedPlanMarkdown: Effect.Effect<string | undefined>;
}

/**
 * Raised when an agent does not accept the session's model selection: the
 * session's model option does not offer it, or the agent answers the write
 * with invalid params. `makeProviderFailure` shows its message to the user;
 * the agent's reply stays on `cause`.
 */
class AcpModelSelectionError extends Schema.TaggedError<AcpModelSelectionError>()(
  "AcpModelSelectionError",
  {
    model: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The agent did not accept the model "${this.model}". Choose another model for this provider, then retry.`;
  }
}

export function acpDefaultPromptFailureClass(cause: unknown): OrchestrationV2ProviderFailureClass {
  if (typeof cause !== "object" || cause === null || !("_tag" in cause)) {
    return "provider_error";
  }
  switch (cause._tag) {
    case "AcpTransportError":
    case "AcpProcessExitedError":
    case "AcpSpawnError":
    case "AcpInputStreamEndedError":
      return "transport_error";
    case "AcpRequestError":
      return "code" in cause && cause.code === -32000 ? "permission_error" : "provider_error";
    default:
      return "provider_error";
  }
}

const isInitialPromptDropped = (context: {
  readonly promptSentAt: number | null;
  readonly promptSequence: number;
  readonly promptDispatched: Deferred.Deferred<void, never>;
}): Effect.Effect<boolean> =>
  context.promptSentAt === null
    ? Effect.succeed(true)
    : context.promptSequence <= 1
      ? Effect.map(Deferred.isDone(context.promptDispatched), (done) => !done)
      : Effect.succeed(false);

const ACP_EOF_EXIT_STATUS_WAIT_MS = 200;
const ACP_INACTIVITY_TEARDOWN_TIMEOUT_MS = 10_000;
export const ACP_MAX_TOTAL_NETWORK_RESUMES_PER_TURN = 6;
// OS exit-status waits and process teardown timeouts must use wall time even under TestClock.
const wallClock = Clock.Clock.defaultValue();

export function acpProcessExitFailureCode(
  cause: unknown,
): "process_killed_by_signal" | "process_exited_nonzero" | undefined {
  let current: unknown = cause;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth++) {
    const record = current as Record<string, unknown>;
    if (record._tag === "AcpProcessExitedError") {
      if (typeof record.signal === "string" && record.signal.length > 0) {
        return "process_killed_by_signal";
      }
      if (typeof record.code === "number" && record.code !== 0) {
        return "process_exited_nonzero";
      }
      return undefined;
    }
    current = record.cause;
  }
  return undefined;
}

function isAcpProcessExitedCause(cause: unknown): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth++) {
    const record = current as Record<string, unknown>;
    if (record._tag === "AcpProcessExitedError") return true;
    current = record.cause;
  }
  return false;
}

export function acpMidTurnTerminationFailureCode(
  cause: unknown,
): "process_killed_by_signal" | "process_exited_nonzero" | "process_stream_ended" | undefined {
  const exitCode = acpProcessExitFailureCode(cause);
  if (exitCode !== undefined) return exitCode;
  let current: unknown = cause;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth++) {
    const record = current as Record<string, unknown>;
    if (record._tag === "AcpProcessExitedError" || record._tag === "AcpInputStreamEndedError") {
      return "process_stream_ended";
    }
    if (record._tag === "AcpTransportError") {
      const detail = typeof record.detail === "string" ? record.detail : "";
      const innerCause = typeof record.cause === "string" ? record.cause : "";
      if (
        record.operation === "read-input-stream" ||
        /\b(eof|stream ended|transport closed|agent exited)\b/i.test(`${detail} ${innerCause}`)
      ) {
        return "process_stream_ended";
      }
    }
    current = record.cause;
  }
  return undefined;
}

function isAcpNetworkOutcomeFailure(
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "code"> | undefined,
): boolean {
  return (
    failure?.class === "transport_error" &&
    (failure.code === "NETWORK_ERROR" || failure.code === "STREAM_IDLE_TIMEOUT")
  );
}

// Token schemas take safe non-negative integers only; clamp sums and drop malformed counts.
function safeAcpTokenCount(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  const count = Math.round(value);
  return Number.isSafeInteger(count) ? count : Number.MAX_SAFE_INTEGER;
}

function safeAcpTokenSum(...counts: ReadonlyArray<number | null | undefined>): number {
  let total = 0;
  for (const count of counts) {
    total = Math.min(total + safeAcpTokenCount(count), Number.MAX_SAFE_INTEGER);
  }
  return total;
}

const isAcpModelSelectionError = Schema.is(AcpModelSelectionError);
const isProviderCompactionUnsupportedError = Schema.is(
  ProviderAdapter.ProviderCompactionUnsupportedError,
);

/**
 * Turn-start refusals that leave the session usable. Other start failures, such as a session that
 * cannot be reopened or a setup step that fails, can mean the agent lost the session, so the
 * server keeps its recovery for them.
 */
const refusedWithSessionIntact = (cause: unknown) =>
  isAcpModelSelectionError(cause) || isProviderCompactionUnsupportedError(cause);

/** A prompt-steered turn spans several prompts, each reporting its own usage. */
function addAcpUsage(
  total: EffectAcpSchema.Usage | undefined,
  usage: EffectAcpSchema.Usage | null | undefined,
): EffectAcpSchema.Usage | undefined {
  if (usage == null) return total;
  if (total === undefined) {
    return {
      totalTokens: safeAcpTokenCount(usage.totalTokens),
      inputTokens: safeAcpTokenCount(usage.inputTokens),
      outputTokens: safeAcpTokenCount(usage.outputTokens),
      ...(usage.thoughtTokens == null
        ? {}
        : { thoughtTokens: safeAcpTokenCount(usage.thoughtTokens) }),
      ...(usage.cachedReadTokens == null
        ? {}
        : { cachedReadTokens: safeAcpTokenCount(usage.cachedReadTokens) }),
      ...(usage.cachedWriteTokens == null
        ? {}
        : { cachedWriteTokens: safeAcpTokenCount(usage.cachedWriteTokens) }),
    };
  }
  const optional = (left: number | null | undefined, right: number | null | undefined) =>
    left == null && right == null ? {} : { value: safeAcpTokenSum(left, right) };
  const thought = optional(total.thoughtTokens, usage.thoughtTokens);
  const cachedRead = optional(total.cachedReadTokens, usage.cachedReadTokens);
  const cachedWrite = optional(total.cachedWriteTokens, usage.cachedWriteTokens);
  return {
    totalTokens: safeAcpTokenSum(total.totalTokens, usage.totalTokens),
    inputTokens: safeAcpTokenSum(total.inputTokens, usage.inputTokens),
    outputTokens: safeAcpTokenSum(total.outputTokens, usage.outputTokens),
    ...("value" in thought ? { thoughtTokens: thought.value } : {}),
    ...("value" in cachedRead ? { cachedReadTokens: cachedRead.value } : {}),
    ...("value" in cachedWrite ? { cachedWriteTokens: cachedWrite.value } : {}),
  };
}

/**
 * Maps one per-turn usage sample (flavors with reportsPerTurnPromptUsage)
 * directly onto TurnTokenUsage: the response's counters already cover exactly
 * this prompt.
 */
export function acpPerTurnPromptUsage(
  usage: EffectAcpSchema.Usage | null | undefined,
  hasSubagents: boolean,
  terminalStatus: OrchestrationV2ProviderTurn["status"],
  geminiUsage = false,
): TurnTokenUsage {
  if (usage == null) {
    return { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents };
  }
  const inputTokens = geminiUsage
    ? safeAcpTokenSum(usage.inputTokens, usage.cachedReadTokens)
    : safeAcpTokenCount(usage.inputTokens);
  const outputTokens = safeAcpTokenCount(usage.outputTokens);
  // TurnTokenUsage contract: input includes cache read + write and reasoning
  // is a subset of output, so clamp counters that exceed their parent and
  // drop the ones the agent left unset. Cache writes are capped at whatever
  // cache reads leave of input, so the pair cannot exceed it.
  const clampSubset = (value: number | null | undefined, parent: number) =>
    value == null ? undefined : Math.min(safeAcpTokenCount(value), parent);
  const cachedInputTokens = clampSubset(usage.cachedReadTokens, inputTokens);
  const cacheCreationTokens = clampSubset(
    usage.cachedWriteTokens,
    inputTokens - (cachedInputTokens ?? 0),
  );
  const reasoningTokens = clampSubset(usage.thoughtTokens, outputTokens);
  return {
    usageScope: "main_agent",
    usageStatus: terminalStatus === "completed" ? "complete" : "partial",
    hasSubagents,
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

/** Work the agent runs outside the turn's own tools and subagents. */
export interface AcpPromptBackgroundActivity {
  /** Work is running now, so the deadline waits even when no progress token is new. */
  readonly holdsDeadline: boolean;
  /**
   * One opaque token per item of work, which changes when that item advances. A token missing
   * from the last check extends the deadline; a token that disappears alone does not.
   */
  readonly progressTokens: ReadonlyArray<string>;
}

interface AcpPromptOutcomeFailure {
  readonly failure: OrchestrationV2ProviderFailure;
  readonly threadDisposition: "reusable" | "broken";
  /** Sends this prompt to carry on, or resends the failed prompt blocks when set to `"resend"`. */
  readonly resumeWith?: string;
  /** Maximum automatic resumes on this turn before failing (defaults to 1). */
  readonly maxResumes?: number;
  /** Delay before resuming; `null` resumes immediately without exponential backoff. */
  readonly retryDelayMs?: number | null;
  /** True when the model produced a planner response within this prompt's window. */
  readonly sawModelProgress?: boolean;
  /** True when prompt delivery could neither be confirmed nor ruled out (vetoes recovery). */
  readonly unknownPromptDelivery?: boolean;
}

export const ACP_PERMISSION_DENIED_TURN_ABORT_CODE = "PERMISSION_DENIED_TURN_ABORT";
export const ACP_PERMISSION_DENIED_MAX_RESUMES = 2;
export const acpPermissionDeniedResumePrompt = (source: "policy" | "user") =>
  source === "user"
    ? "The user denied the previous tool call, which interrupted the turn and cancelled any parallel tool calls in that step. Do not retry or circumvent the denied action; respond to the user or proceed without performing it."
    : "The previous tool call was denied by permission policy, which interrupted the turn and cancelled any parallel tool calls in that step. Do not retry or circumvent the denied action; continue your work without it and complete your response.";

type AcpPromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: {
    readonly retired?: boolean;
    readonly expectedUserInputs?: number;
    readonly expectedTurnUserInputs?: number;
  },
) => Effect.Effect<AcpPromptOutcomeFailure | "completed" | undefined>;

/** An approval card Onicode asks itself, for a request whose decision Onicode owns. */
export interface OnicodeApprovalCard {
  readonly prompt: string;
  /** Today's push-hook details, which old clients render as they are. */
  readonly pushHooks?: ProviderApprovalPushHooks;
  readonly codeMode?: CodeModeCard;
  readonly pushHooksByCwd?: Readonly<Record<string, ProviderApprovalPushHooks>>;
  /** Offered after the flavor's accept option, e.g. a thread-wide allow Onicode keeps itself. */
  readonly extraOptions?: ReadonlyArray<ProviderApprovalOption>;
}

/** Whether `onDecision`'s answer lets the call run. */
export const isAcceptedDecision = (decision: ProviderApprovalDecision) =>
  decision === "accept" || decision === "acceptForSession";

export type OnicodePermissionDecision =
  | undefined
  | { readonly _tag: "Allow" }
  | { readonly _tag: "Deny" }
  | {
      readonly _tag: "Ask";
      readonly card: OnicodeApprovalCard;
      /**
       * The person's answer; `acceptForSession` is the card's thread-wide option, and `cancel`
       * also reports a wait that ended unanswered.
       */
      readonly onDecision: (decision: ProviderApprovalDecision) => Effect.Effect<void>;
    };

export interface AcpApprovalPresentation {
  readonly requestKind?: ProviderRequestKind;
  readonly prompt?: string;
}
export interface AcpAdapterFlavor {
  readonly buildAttachmentPrompt?: (input: {
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    readonly promptCapabilities: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
  }) => Effect.Effect<ReadonlyArray<EffectAcpSchema.ContentBlock>, EffectAcpErrors.AcpError>;
  readonly promptFailure?: (cause: unknown) => OrchestrationV2ProviderFailure;
  /** The flavor's runtime refuses a version the policy rates broken when it starts. */
  readonly checksVersionAtHandshake?: boolean;
  /**
   * Runs before `session/prompt`; the check reports a failure hidden by a clean stop or a
   * retired (silent) prompt, or `completed` if the agent had finished. A failure restarts the
   * runtime; a `broken` thread starts a fresh session. A prompt-steer passes its turn's first
   * check as `turnStart`, so evidence from earlier in the turn still counts.
   */
  readonly watchPromptOutcome?: (
    sessionId: string,
    turnStart?: AcpPromptOutcomeCheck,
    model?: string,
  ) => Effect.Effect<AcpPromptOutcomeCheck>;
  readonly requiresSignIn?: (cause: unknown) => boolean;
  /**
   * Runs before attachment paths, Onicode instructions and native slash-command detection,
   * so a rewrite can turn the user's text into a native command.
   */
  readonly rewriteUserText?: (
    text: string,
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
  ) => Effect.Effect<string, never, ChildProcessSpawner.ChildProcessSpawner>;
  /**
   * Whether a message runs as the agent's own command, given the turn's directory and the active
   * session's advertised command names once it has sent them. Classifying history gets
   * `undefined`, since the catalog may have changed since that message ran. Absent: a leading
   * `/name` it advertises.
   */
  readonly runsAsNativeCommand?: (
    message: { readonly text: string; readonly attachments: ReadonlyArray<unknown> },
    turn:
      | { readonly cwd: string; readonly advertisedCommands: ReadonlySet<string> | undefined }
      | undefined,
  ) => boolean;
  /**
   * Optional per-turn dynamic app-context enrichment (e.g. capability-dependent UI surface
   * signatures delivered via turn context so session system prompts stay byte-stable).
   */
  readonly dynamicAppContext?: (input: {
    readonly appContext: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
    readonly capabilities: ReadonlySet<string> | undefined;
  }) => ProviderAdapter.ProviderAdapterTurnInput["appContext"];
  /**
   * Keys produced by `dynamicAppContext` that are Onicode-authored and rendered verbatim without
   * `<external_...>` fencing or XML escaping.
   */
  readonly trustedAppContextKeys?: ReadonlySet<string>;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly clientCapabilitiesMeta?: NonNullable<
    EffectAcpSchema.InitializeRequest["clientCapabilities"]
  >["_meta"];
  readonly mcpOverHttp?: boolean;
  /**
   * Read once per runtime spawn. `"plugin"`: the agent loads Onicode's server from its own profile,
   * so the session lists no `onicode`.
   */
  readonly onicodeDelivery?: Effect.Effect<AcpOnicodeDelivery>;
  readonly normalizeSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
  /** Extract provider-specific context usage while preserving the original session update. */
  readonly extractContextUsage?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => ThreadTokenUsageSnapshot | undefined;
  /**
   * Agent updates that belong to no turn (Kiro's own cloud-config fetch). They
   * are dropped before anything reads them, so they neither show in the turn
   * nor count as it starting.
   */
  readonly ignoreSessionUpdate?: (notification: EffectAcpSchema.SessionNotification) => boolean;
  readonly onAvailableCommandsUpdate?: (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
  ) => Effect.Effect<void>;
  readonly onSessionConfigurationUpdate?: (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    modeState: AcpSessionModeState | undefined,
    modelState: EffectAcpSchema.SessionModelState | null | undefined,
    options?: { readonly lastCatalogKey?: string | null; readonly supportsAudioInput?: boolean },
  ) => Effect.Effect<string | null | void>;
  readonly onUrlElicitation?: (input: {
    readonly elicitationId: string;
    readonly url: string;
    readonly message: string;
  }) => Effect.Effect<boolean>;
  /**
   * The adapter applies the schema's `required` list to the returned form, so `respond` gets no
   * entry for a single choice the user skipped and leaves that field out of its content.
   */
  readonly extractElicitationForm?: (
    request: EffectAcpSchema.CreateElicitationRequest,
  ) => ElicitationQuestionForm | undefined;
  readonly withRuntimeStartup?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly makeRuntime: (
    input: AcpAdapterRuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly customModels?: ReadonlyArray<string>;
  /** The agent may run another model than session/new reports, so the model is always written. */
  readonly alwaysSetModel?: boolean;
  /** Values the client shows for options a new session's selection leaves unset. */
  readonly unsetOptionDefaults?: Effect.Effect<NonNullable<ModelSelection["options"]>>;
  readonly resolveModelId?: (selection: ModelSelection) => string | undefined;
  /**
   * The agent advertises its model option only after `session/new` returns
   * (Kiro sends it in a `config_option_update`), so in-session model switching
   * is not inferred from the setup result.
   */
  readonly modelOptionArrivesLate?: boolean;
  /** How long an idle session stays open before Onicode releases the agent process. */
  readonly idleTimeoutMs?: number;
  readonly getModelContextWindow?: (
    selection: ModelSelection,
    session: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) => number | undefined;
  readonly applyModelSelection?: (input: {
    readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
    readonly startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<string | undefined, EffectAcpErrors.AcpError>;
  /**
   * Model-selection option ids `applyModelSelection` sets itself under a
   * native id, which the generic option loop then skips (Kiro's
   * `reasoningEffort` is its `effortLevel`).
   */
  readonly ownedModelOptionIds?: ReadonlyArray<string>;
  readonly lockSessionModeToPolicy?: true;
  readonly sessionModeForPolicy?: (
    policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  ) => string | undefined;
  /**
   * Native select-option values to apply for a runtime policy (e.g. Kiro's
   * `autopilot`), set on every session configure. A value the session does
   * not advertise is skipped; an agent rejecting it fails the session.
   */
  readonly sessionConfigForPolicy?: (
    policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  ) => ReadonlyArray<{ readonly id: string; readonly value: string }>;
  /**
   * The runtime mode a native session mode grants, for flavors whose modes are permission levels.
   * A picked mode this does not place within the thread's runtime mode is not applied.
   */
  readonly runtimeModeForSessionMode?: (modeId: string) => RuntimeMode | undefined;
  readonly clientFileSystem?: {
    /** `policy`: the turn's, or the session's between turns; reads may follow its runtime mode. */
    readonly readTextFile: (
      request: EffectAcpSchema.ReadTextFileRequest,
      policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
      threadId: ThreadId,
    ) => Effect.Effect<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError>;
    readonly writeTextFile?: (
      request: EffectAcpSchema.WriteTextFileRequest,
      cwd: string | null,
      extraRoots?: ReadonlyArray<string>,
    ) => Effect.Effect<EffectAcpSchema.WriteTextFileResponse, EffectAcpErrors.AcpError>;
  };
  readonly extractPermissionQuestion?: (request: EffectAcpSchema.RequestPermissionRequest) =>
    | {
        readonly question: OrchestrationV2UserInputQuestion;
        readonly respond: (
          answers: ProviderUserInputAnswers,
        ) => EffectAcpSchema.RequestPermissionResponse | undefined;
      }
    | undefined;
  /** Grok Auto asks only about classifier refusals; Onicode policy must not auto-approve them. */
  readonly permissionDisposition?: (
    policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
    request: EffectAcpSchema.RequestPermissionRequest,
    scope: { readonly threadId: ThreadId },
  ) => AcpPermissionDisposition;
  readonly approvalOptions?: (
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => ReadonlyArray<ProviderApprovalOption>;
  /** Overrides card kind or prompt from vendor-specific permission fields without altering policy grants. */
  readonly approvalPresentation?: (
    request: EffectAcpSchema.RequestPermissionRequest,
    parsed: AcpPermissionRequest,
    tracked?: AcpToolCallState,
  ) => AcpApprovalPresentation | undefined;
  /** Options Onicode may answer with; the rest (e.g. Devin's bypass-permissions plan exit) are never sent. */
  readonly answerablePermissionOptions?: (
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => ReadonlyArray<EffectAcpSchema.PermissionOption>;
  /**
   * The request is one `onicodePermission` decides (a call of Onicode's own tool). It waits for
   * its turn like an ask, never grants the tool kind for the turn, and offers no session option.
   */
  readonly claimsPermission?: (request: EffectAcpSchema.RequestPermissionRequest) => boolean;
  /**
   * Onicode's `run_code` entry does not ask for this agent, so its own permission request is the
   * script's only approval and is never let through as Onicode's.
   */
  readonly ownsRunCodeApproval?: boolean;
  /**
   * The agent exits `session/prompt` with `end_turn` (no follow-up reply) after a `reject_once`
   * permission response, so Onicode resumes or fails the turn instead of completing silently.
   */
  readonly abortsTurnOnPermissionDeny?: boolean;
  /**
   * Onicode's decision for a claimed request, run once when it is handled. Undefined leaves it to
   * `permissionDisposition`; `Ask` shows `card` and reports the person's answer to `onDecision`.
   */
  readonly onicodePermission?: (input: {
    readonly threadId: ThreadId;
    readonly policy: ProviderAdapter.ProviderAdapterRuntimePolicy;
    readonly request: EffectAcpSchema.RequestPermissionRequest;
  }) => Effect.Effect<OnicodePermissionDecision>;
  /**
   * "Send now" for a steer that already went out with the prompt: stops what keeps the agent from
   * reading it, or asks the adapter to cancel and re-send queued steers when safe.
   */
  readonly onSteerNow?: (context: AcpSteerNowContext) => Effect.Effect<void>;
  readonly onSessionEvent?: (
    event: AcpSessionRuntime.AcpSessionRuntimeEvent,
    cwd: string,
  ) => Effect.Effect<void>;
  readonly subagentsIdleOnTurnCompletion?: boolean;
  /** True when the agent owns its descendant process groups so background work dies with the process. */
  readonly backgroundTasksEndWithProcess?: true;
  /** Whether a selection change preserves the native tokenizer and context window telemetry. */
  readonly canReuseContextUsage?: ProviderAdapter.ProviderAdapterSessionRuntime["canReuseContextUsage"];
  /** Normalizes turn-scoped options out of the thread-load cache key to avoid redundant resumes. */
  readonly normalizeThreadLoadModelSelection?: ProviderAdapter.ProviderAdapterSessionRuntime["normalizeThreadLoadModelSelection"];
  /**
   * Subagents that outlive the prompt with no end update; asked when a prompt or reply ends.
   * `atWork` holds the turn open, `parked` are idle but alive and polled (`parkedChildrenOnly`)
   * until they wake or show in `ended`; others become `failed` (when named) or `idle`.
   */
  readonly subagentsOutlivingPrompt?: (input: {
    readonly sessionId: string;
    readonly nativeTaskIds: ReadonlyArray<string>;
    readonly childSessionIds?: ReadonlyMap<string, ReadonlyArray<string>>;
    readonly parkedChildrenOnly?: boolean;
    readonly parkedTaskIds?: ReadonlyArray<string>;
  }) => Effect.Effect<AcpOutlivingSubagentState>;
  /** Tool calls that can wake, park, or kill an outliving subagent (e.g. Antigravity swarm tools). */
  readonly toolMayChangeOutlivingSubagents?: (toolCall: AcpToolCallState) => boolean;
  /**
   * Outliving subagents of the session the agent reports alive, keyed by launching tool call id.
   * Ones this adapter no longer tracks (a restart or failed run lost them) rejoin the current run,
   * `parked` ones as idle so they are watched for a wake.
   */
  readonly outlivingSubagentsAtWork?: (input: { readonly sessionId: string }) => Effect.Effect<
    ReadonlyArray<{
      readonly nativeTaskId: string;
      readonly childSessionId: string;
      readonly title: string;
      readonly prompt: string;
      readonly parked?: boolean;
    }>
  >;
  /**
   * Reads projected timeline entries for a subagent whose provider writes child work to a local
   * transcript instead of streaming child ACP notifications. Called periodically while active and
   * once more with `finalize: true` before transitioning the subagent to a terminal or idle state.
   * `model` is the model the child reports it ran, when its transcript names one.
   */
  readonly readSubagentTranscript?: (input: {
    readonly sessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId: string | null;
    readonly launch: { readonly title: string | null; readonly prompt: string };
    readonly siblings: ReadonlyArray<{
      readonly nativeTaskId: string;
      readonly title: string | null;
      readonly prompt: string;
    }>;
    readonly finalize: boolean;
  }) => Effect.Effect<{
    readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
    readonly model?: string | undefined;
  }>;
  readonly supportsCompaction?: boolean;
  /** Sends `/compact` as a prompt, only to sessions whose advertised commands include `compact`. */
  readonly compactViaAdvertisedCommand?: boolean;
  /**
   * The agent sends no `compaction_update`, for its own compactions or `/compact`, and its
   * `usage_update` reports the context's current size, so a sharp drop marks a compaction.
   */
  readonly reportsCompactionAsUsageDrop?: boolean;
  /**
   * Native steering: `send` queues a message into the running turn and returns the
   * agent's id for it, which `injectedSteerId` reads from the update that delivers it.
   * No id means the running turn reads the message once the agent accepts it.
   */
  readonly steering?: {
    readonly send: (
      runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
      sessionId: string,
      text: string,
      images: ReadonlyArray<EffectAcpSchema.ContentBlock>,
    ) => Effect.Effect<string | undefined, EffectAcpErrors.AcpError>;
    readonly injectedSteerId?: (
      notification: EffectAcpSchema.SessionNotification,
    ) => string | undefined;
    /** A message only a prompt expands, such as a skill mention, runs as the next turn. */
    readonly declines?: (text: string) => boolean;
  };
  /**
   * Steers with another `session/prompt` while one runs: the agent answers the running prompt
   * `end_turn` and carries the turn on under the new one, leaving its tools and subagents alone.
   */
  readonly steersWithPrompt?: (
    initializeResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["initializeResult"],
  ) => boolean;
  /**
   * `_meta` that marks a `steersWithPrompt` prompt as a steer while the turn's prompt is open.
   * An agent that refuses it with -32600 (its turn ended first) gets the steer as a plain prompt.
   */
  readonly steerPromptMeta?: NonNullable<EffectAcpSchema.PromptRequest["_meta"]>;
  /**
   * Optional per-turn boundary classifier for `steersWithPrompt` flavors whose agent can finish
   * an in-flight reply before starting a steered prompt.
   */
  readonly promptSteerBoundary?: () => AcpPromptSteerBoundary;
  /**
   * Optional per-turn native delivery watcher for `steersWithPrompt` flavors whose agent does not
   * echo own prompts over ACP when dequeuing a steer.
   */
  readonly watchPromptSteerDelivery?: (input: {
    readonly sessionId: string;
    readonly isContinuationTurn: boolean;
  }) => Effect.Effect<AcpPromptSteerDeliveryWatcher>;
  /**
   * Matches an ACP error returned when a prompt-steer raced a permission/question request so the
   * adapter can wait for the request to resolve and retry without failing the turn.
   */
  readonly isSteerBlockedByPendingRequestError?: (error: EffectAcpErrors.AcpError) => boolean;
  /**
   * Native fork from an earlier turn. `nativeTurnId` reads the agent's id for a running
   * turn's prompt, which the turn keeps as its native ref; forking from that turn sends
   * `forkMeta(id)` as the `session/fork` `_meta`.
   */
  readonly forkFromTurn?: {
    readonly supported: (
      initializeResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["initializeResult"],
    ) => boolean;
    readonly nativeTurnId: (
      notification: EffectAcpSchema.SessionNotification,
    ) => string | undefined;
    readonly forkMeta: (
      nativeTurnId: string,
    ) => NonNullable<EffectAcpSchema.ForkSessionRequest["_meta"]>;
  };
  /**
   * Compacts with the agent's own request, for agents that answer a `/compact` prompt as chat.
   * Compaction is refused when `supported` rejects the running agent's `initialize` result.
   */
  readonly compactSession?: {
    readonly supported: (
      initializeResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["initializeResult"],
    ) => boolean;
    readonly compact: (
      runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
      sessionId: string,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  };
  readonly runtimeHarness?: string;
  readonly registerExtensions?: (
    context: AcpAdapterExtensionContext,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly extractSubagentSessionEvent?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => AcpSubagentSessionEvent | undefined;
  readonly extractSubagentUpdate?: (
    toolCall: AcpToolCallState,
  ) => AcpAdapterSubagentUpdate | undefined;
  /** The child sessions a running tool call holds the parent on until the call returns. */
  readonly extractSubagentWait?: (toolCall: AcpToolCallState) => ReadonlyArray<string>;
  readonly isProvisionalSubagentTool?: (toolCall: AcpToolCallState) => boolean;
  readonly normalizeToolCall?: (toolCall: AcpToolCallState) => AcpToolCallState;
  readonly isCancelledToolCall?: (payload: unknown) => boolean;
  readonly extractProposedPlanMarkdown?: (toolCall: AcpToolCallState) => string | undefined;
  readonly extractBackgroundTaskId?: (toolCall: AcpToolCallState) => string | undefined;
  /** Distinguishes commands from monitors when lifecycle notifications omit their kind. */
  readonly isBackgroundCommandTool?: (toolCall: AcpToolCallState) => boolean;
  readonly extractBackgroundToolMutation?: (text: string) => ReadonlyArray<{
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
    readonly appendOutput: string;
  }>;
  readonly extractSubagentEndNotice?: (text: string) =>
    | {
        readonly childSessionId: string;
        readonly status: "completed" | "failed";
      }
    | undefined;
  readonly extractBackgroundTaskCompletion?: (toolCall: AcpToolCallState) => ReadonlyArray<{
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
    readonly appendOutput: string;
  }>;
  readonly isPersistentBackgroundTool?: (toolCall: AcpToolCallState) => boolean;
  /**
   * A tool the agent goes on running after its prompt ends, and reports on by itself when the
   * tool ends. With `deferFinalizeForBackgroundWork`, the turn stays open until then.
   */
  readonly toolOutlivesPrompt?: (toolCall: AcpToolCallState) => boolean;
  /**
   * Finalize a settled turn held only by running commands once the session has been silent for
   * `timeout`, so a command that never reports back cannot leave the thread in Working forever.
   * Other holds (questions, schedules, subagents) keep the turn open as before.
   */
  readonly postSettleCommandHold?: {
    readonly timeout: Duration.Input;
    readonly isCommand: (toolCall: AcpToolCallState) => boolean;
  };
  readonly isProviderWakeNotification?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => boolean;
  readonly deferFinalizeForBackgroundWork?: AcpNegotiatedFlag;
  /**
   * Every model reply ends with `usage_update`, also the ones the agent starts with no prompt
   * open. A turn that ends on the deferred finalize waits for it instead of the short debounce.
   */
  readonly replyEndsWithUsageUpdate?: boolean;
  /**
   * True when the agent has a queued wake or a reply that has not streamed yet, checked before
   * finalizing a settled prompt or its deferred debounce so the turn waits through
   * `ACP_OPEN_REPLY_QUIET_LIMIT`. `betweenSteps` marks deferred quiet checks where the agent may
   * have gone quiet between a tool step or compaction checkpoint and its next model call.
   */
  /** `true` if a reply is pending, `false` if settled, `undefined` if the probe was unavailable. */
  readonly hasPendingReply?: (
    sessionId: string,
    betweenSteps?: boolean,
  ) => Effect.Effect<boolean | undefined>;
  /**
   * Identifies an unseen native compaction checkpoint (such as Antigravity's trailing `CHECKPOINT`
   * step) whose pre-compaction `usage_update` does not drop context usage and does not close the
   * model's reply.
   */
  readonly readPendingCompaction?: (
    sessionId: string,
  ) => Effect.Effect<
    { readonly compactionId: string; readonly continuesReply?: boolean } | undefined
  >;
  /**
   * Bounded idle-release hold for silent post-wake work on the agent's native session records.
   * Exposed via `ProviderAdapterSessionRuntime.holdsIdleRelease` so idle eviction stays capped by
   * `maxIdlePinMs` rather than pinning indefinitely as process-bound background work.
   */
  readonly holdsIdleRelease?: (sessionId: string, agentStartedAt: number) => Effect.Effect<boolean>;
  /** The model the agent ran the session's latest reply on, when ACP does not report it. */
  readonly executedModel?: (sessionId: string) => Effect.Effect<string | undefined>;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Interrupt the local prompt fiber before `session/cancel` (Grok wedged prompts). */
  readonly interruptPromptOnCancel?: boolean;
  /**
   * Hold `session/cancel` until an update after `session/prompt` matches `isStart`,
   * or `bound` has passed; skip it if the prompt settles first. Kiro 2.27.1 can
   * drop a cancel sent just after the prompt and run the turn to completion.
   */
  readonly cancelAfterPromptStarts?: {
    readonly isStart: (update: EffectAcpSchema.SessionUpdate) => boolean;
    readonly bound: Duration.Input;
  };
  /**
   * The agent's PromptResponse.usage counters read per-turn. The ACP spec
   * leaves usage semantics open, so this stays unset until proven live.
   */
  readonly reportsPerTurnPromptUsage?: boolean;
  /** Antigravity 1.5+ usage: inputTokens leaves out cachedReadTokens, while outputTokens already includes thoughtTokens. */
  readonly geminiPromptUsage?: boolean;
  /**
   * Fails a dispatched prompt after this long with no update for its session while no
   * agent request, tool or subagent is open, and replaces the agent before the next turn.
   */
  readonly promptInactivityTimeout?: Duration.Input;
  /**
   * After `usage_update` closes a reply while `session/prompt` stays silent, verify the native
   * outcome once this grace elapses and complete and recycle the runtime if the turn finished.
   */
  readonly unsettledReplyVerifyGrace?: Duration.Input;
  /**
   * Checks provider-managed background activity (such as a native swarm worker running outside
   * this turn's ACP tool/subagent stream) before `promptInactivityTimeout` retires an open prompt.
   * `agentStartedAt` is the clock millis when the current agent process started: work recorded
   * before it cannot be alive. A prompt retired while this still reports work ends as failed.
   */
  readonly readPromptBackgroundActivity?: (
    sessionId: string,
    agentStartedAt: number,
  ) => Effect.Effect<AcpPromptBackgroundActivity | undefined>;
  /** Grok can retain task_already_running until process exit. */
  readonly restartRuntimeAfterInterrupt?: boolean;
  /** Prompt failures after which the agent process keeps failing until replaced. */
  readonly restartRuntimeAfterPromptError?: (error: unknown) => boolean;
  readonly restartRuntimeOnEveryInterrupt?: boolean;
  /**
   * A process holding a replaced Onicode credential restarts before a turn: once it is idle for
   * `"rotate"`, at once for `"expired"`, whose credential is already revoked.
   */
  readonly credentialRotation?: {
    readonly state: (
      threadId: ThreadId,
    ) => Effect.Effect<McpProviderSessions.CredentialRotationState>;
    readonly busy: (threadId: ThreadId) => Effect.Effect<boolean>;
  };
  /** Checked before a user turn on an idle runtime; true replaces it and resumes the session. */
  readonly shouldRestartRuntimeBeforeTurn?: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<boolean>;
  /** Reactivates sessions with session/resume even when session/load is offered. */
  readonly preferSessionResume?: boolean;
  /**
   * Cancel a freshly resumed session before its first restart-continuation prompt when no detached
   * subagents are running, clearing any auto-resume the agent started before `session/resume`
   * attached client MCP servers.
   */
  readonly cancelResumedSessionBeforeRestartContinuation?: boolean;
  /** The agent answers config and model requests while a prompt runs, so changes apply mid-turn. */
  readonly appliesModelSelectionLive?: boolean;
  readonly terminateRuntimeProcessGroupOnInterrupt?: boolean;
  readonly preserveRuntimeOnSettledInterrupt?: boolean;
  readonly enablePostSettleContinuation?: AcpNegotiatedFlag;
  /** A native request after prompt settlement starts a continuation before it is handled. */
  readonly wakeOnDetachedRequest?: boolean;
  /** Settle on native idle after the accepted user echo, only on negotiated ACP v2. */
  readonly followAgentWorkState?: boolean;
  /**
   * Grok CLI currently accepts and vision-processes image blocks while still
   * reporting the capability as false; without this override, screenshot turns
   * fail before `session/prompt`.
   */
  readonly supportsImagePrompts?: boolean;
  /**
   * True when this session's native system prompt carries Onicode's PR-linking instructions, so
   * turns omit them. Must use the same negotiated check that sent them on session setup.
   */
  readonly sessionCarriesPullRequestLinking?: (
    initializeResult: EffectAcpSchema.InitializeResponse,
  ) => boolean;
  /** Fires once per `run_code` tool call when it reaches a terminal projected item status. */
  readonly onRunCodeItemSettled?: (status: RunCodeItemStatus) => Effect.Effect<void>;
}

/**
 * A flavor flag that is either fixed, or read from the agent's `initialize` result for
 * agents identified only there, such as one launched through a wrapper command.
 */
type AcpNegotiatedFlag =
  | boolean
  | ((initializeResult: EffectAcpSchema.InitializeResponse) => boolean);

const readNegotiatedFlag = (
  flag: AcpNegotiatedFlag | undefined,
  initializeResult: EffectAcpSchema.InitializeResponse,
) => (typeof flag === "function" ? flag(initializeResult) : flag === true);

function acpSupportsImagePrompts(input: {
  readonly flavorSupportsImagePrompts?: boolean | undefined;
  readonly negotiatedImage?: boolean | undefined;
}): boolean {
  return input.flavorSupportsImagePrompts === true || input.negotiatedImage === true;
}

function hasWavAudio(bytes: Buffer): boolean {
  const riffSize = bytes.readUInt32LE(4);
  const end = riffSize === 0xffffffff ? bytes.length : riffSize + 8;
  let blockAlign = 0;
  for (let offset = 12; offset + 8 <= end;) {
    const tag = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8;
    if (tag === "data") {
      const length = size === 0xffffffff && riffSize === 0xffffffff ? end - offset : size;
      return blockAlign > 0 && length >= blockAlign && offset + length <= end;
    }
    if (offset + size > end) return false;
    if (tag === "fmt ") {
      if (size < 16 || !bytes.readUInt16LE(offset + 2) || !bytes.readUInt32LE(offset + 4))
        return false;
      blockAlign = bytes.readUInt16LE(offset + 12);
    }
    offset += size + (size & 1);
  }
  return false;
}

export function acpScopedNativeId(instanceId: ProviderInstanceId, nativeId: string): string {
  return `provider-instance:${encodeURIComponent(instanceId)}:${nativeId}`;
}

function acpProviderItemNativeId(input: {
  readonly instanceId: ProviderInstanceId;
  readonly itemIdentityVersion: 2 | undefined;
  readonly nativeId: string;
}): string {
  return input.itemIdentityVersion === 2
    ? acpScopedNativeId(input.instanceId, input.nativeId)
    : input.nativeId;
}

export type AcpSubagentSessionEvent =
  | {
      readonly type: "state";
      readonly childSessionId: string;
      readonly parentSessionId: string;
      /** Omitted leaves the activity unchanged. */
      readonly status?: "running" | "completed" | "failed" | "cancelled";
      readonly result: string | null;
      /** Omitted leaves the title unchanged. */
      readonly title?: string | null;
    }
  | {
      readonly type: "delegation";
      readonly childSessionId: string;
      readonly parentSessionId: string | null;
      readonly delegationId: string;
      readonly prompt: string;
    }
  | {
      /** A session_message this session sent or merely carries; it delegates nothing. */
      readonly type: "message";
      readonly senderSessionId: string | null;
      readonly recipientSessionId: string | null;
    };

export interface AcpOutlivingSubagentFailure {
  readonly message: string;
  readonly childKey?: string | undefined;
  readonly occurredAt?: DateTime.Utc | undefined;
  readonly itemId?: string | undefined;
}

export interface AcpOutlivingSubagentFailureReport {
  readonly failures: ReadonlyArray<AcpOutlivingSubagentFailure>;
  /**
   * Child keys of siblings under the same task id that finished cleanly (not failed, canceled, or
   * stopped) and may still owe a closing reply. When present, trailing drain checks every listed key.
   */
  readonly cleanSiblingChildKeys?: ReadonlyArray<string> | undefined;
}

export interface AcpOutlivingSubagentState {
  readonly atWork: ReadonlyArray<string>;
  readonly parked?: ReadonlyArray<string>;
  readonly ended?: ReadonlyArray<string>;
  readonly workerIds?: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly failed: ReadonlyMap<string, AcpOutlivingSubagentFailureReport>;
  /** Task ids positively confirmed settled without error (never populated on read failures). */
  readonly settledClean?: ReadonlySet<string> | undefined;
}

export interface AcpAdapterSubagentUpdate {
  readonly nativeTaskId: string;
  readonly prompt: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly status:
    | "pending"
    | "running"
    | "idle"
    | "completed"
    | "failed"
    | "interrupted"
    | "cancelled";
  readonly childSessionId: string | null;
  readonly result: string | null;
  readonly suppressNormalTool?: boolean;
  /** The parent keeps working while it runs; once reported, it sticks. */
  readonly background?: boolean;
  /** With `idle`: the child is alive and waits to be woken. */
  readonly parked?: boolean;
}

export type AcpSubagentTranscriptEntry = (
  | {
      readonly kind: "reasoning";
      readonly itemId: string;
      readonly text: string;
      readonly status: "running" | "completed";
      readonly title?: string | null | undefined;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "tool";
      readonly itemId: string;
      readonly toolCall: AcpToolCallState;
      readonly projectedStatus?: "interrupted" | undefined;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "assistant_message";
      readonly itemId: string;
      readonly text: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "user_message";
      readonly itemId: string;
      readonly text: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "error";
      readonly itemId: string;
      readonly message: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
) & {
  /** Names the transcript an entry came from when one subagent call runs several children. */
  readonly childKey?: string | undefined;
};

export interface AcpAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly flavor: AcpAdapterFlavor;
  readonly selfInvocation: SelfInvocation;
  readonly clientTerminals?: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly shellCommands?: boolean;
  };
  readonly nativeLogging?: (threadId: ThreadId) => AcpAdapterNativeLogging;
  readonly viewedIdlePolicy?: () => ProviderAdapter.ViewedIdlePolicy;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly testHooks?: {
    readonly onDeferredFinalizeScheduled?: (debounce: Duration.Input) => Effect.Effect<void>;
    readonly onParkedSubagentPollState?: (
      state: "waiting" | "polling" | "stopped",
    ) => Effect.Effect<void>;
    readonly onSubagentTranscriptPollState?: (
      state: "waiting" | "polling" | "stopped",
    ) => Effect.Effect<void>;
    readonly onPromptInactivityCheck?: (
      outcome: "done" | "rearm" | "retired",
    ) => Effect.Effect<void>;
    readonly inactivityTeardownTimeoutMillis?: number;
    /** `cancelAfterPromptStarts`: Stop is holding `session/cancel` until the prompt starts. */
    readonly onCancelHeld?: () => Effect.Effect<void>;
    readonly afterPromptWireSettled?: () => Effect.Effect<void>;
    readonly afterPromptSettledWithBackgroundWork?: () => Effect.Effect<void>;
    readonly afterPromptCallback?: () => Effect.Effect<void>;
    readonly onContinuationTurnPublished?: () => Effect.Effect<void>;
    readonly onContinuationWakeDrain?: () => Effect.Effect<void>;
    readonly beforeWakeContinuationOffer?: () => Effect.Effect<void>;
    readonly onNativeResponseLifecycle?: (event: {
      readonly generation?: number;
      readonly requestId?: string;
      readonly type:
        | "admission_rejected"
        | "failed"
        | "late_noop"
        | "registered"
        | "removed"
        | "timer_exited"
        | "timer_started"
        | "watcher_exited"
        | "watcher_started";
    }) => Effect.Effect<void>;
  };
}

import { AcpProviderCapabilities } from "./capabilities.ts";
export { AcpProviderCapabilities };

function canSwitchModelInSession(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  models: EffectAcpSchema.SessionModelState | null | undefined,
): boolean {
  return findModelConfigOption(configOptions) !== undefined || models != null;
}

const STEER_DELIVERY_BOUND = "2 seconds";

/**
 * `session/fork` `_meta` for a fork from `providerTurnId`: none for the session head,
 * the flavor's meta for a turn the agent named, or `null` when the agent can't fork there.
 */
function forkFromTurnMetaFor(input: {
  readonly driver: ProviderDriverKind;
  readonly flavor: Pick<AcpAdapterFlavor, "forkFromTurn">;
  readonly canForkFromTurn: boolean;
  readonly forkInput: ProviderAdapter.ProviderAdapterForkThreadInput;
}): NonNullable<EffectAcpSchema.ForkSessionRequest["_meta"]> | undefined | null {
  const { forkInput } = input;
  if (forkInput.providerTurnId === undefined) return undefined;
  const turns = (forkInput.sourceProviderTurns ?? []).filter(
    (turn) => turn.providerThreadId === forkInput.sourceProviderThread.id,
  );
  const target = turns.find((turn) => turn.id === forkInput.providerTurnId);
  if (target === undefined) return null;
  if (turns.every((turn) => turn.ordinal <= target.ordinal)) return undefined;
  const ref = target.nativeTurnRef;
  if (
    input.flavor.forkFromTurn === undefined ||
    !input.canForkFromTurn ||
    ref === null ||
    ref.driver !== input.driver ||
    ref.strength !== "strong" ||
    ref.nativeId === null
  ) {
    return null;
  }
  return input.flavor.forkFromTurn.forkMeta(ref.nativeId);
}

function isCompactionMessage(message: ProviderAdapter.ProviderAdapterTurnMessage): boolean {
  return message.text.trim().toLowerCase() === "/compact" && message.attachments.length === 0;
}

/** `/compact`, optionally followed by preservation instructions that some agents accept. */
function isCompactCommand(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}): boolean {
  return /^\/compact(?:\s|$)/i.test(message.text.trim()) && message.attachments.length === 0;
}

/** A leading `/name` the session advertises; before it advertises any, every one may run. */
function runsAsAdvertisedCommand(
  text: string,
  advertisedCommands: ReadonlySet<string> | undefined,
): boolean {
  if (advertisedCommands === undefined) return ProviderAdapter.opensWithSlashCommand(text);
  const name = /^\/(\S+)/u.exec(text.trim())?.[1];
  return name !== undefined && advertisedCommands.has(name.toLowerCase());
}

function negotiatedCapabilities(
  base: OrchestrationV2ProviderCapabilities,
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  modelOptionArrivesLate: boolean,
  forksFromTurn: boolean,
  steersWithPrompt: boolean,
  confirmsSteerRead: boolean,
): OrchestrationV2ProviderCapabilities {
  const agent = started.initializeResult.agentCapabilities ?? {};
  const session = agent.sessionCapabilities;
  const setup = started.sessionSetupResult;
  const canSwitchModel =
    modelOptionArrivesLate || canSwitchModelInSession(setup.configOptions, setup.models);
  const canLoad = agent.loadSession === true;
  const canFork = session?.fork != null;
  return {
    ...base,
    sessions: {
      ...base.sessions,
      supportsModelSwitchInSession: canSwitchModel,
    },
    threads: {
      ...base.threads,
      canReadThreadSnapshot: canLoad,
      canForkThread: canFork,
      canForkFromTurn: canFork && forksFromTurn,
    },
    turns: {
      ...base.turns,
      supportsActiveSteering: base.turns.supportsActiveSteering || steersWithPrompt,
      ...(steersWithPrompt && confirmsSteerRead ? { activeSteeringConfirmsRead: true } : {}),
    },
    tools: {
      ...base.tools,
      supportsMcpTools: true,
    },
    checkpointing: {
      ...base.checkpointing,
      providerCanReadConversationSnapshot: canLoad,
    },
  };
}

interface AcpMcpContext {
  readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly endpoint?: string;
  readonly authorization?: string;
  readonly onicodeDelivery: AcpOnicodeDelivery;
  readonly mcpProviderSessionId?: string;
  readonly mcpCapabilities?: ReadonlySet<string>;
}

// A GUI-subsystem executable (packaged Windows desktop) does not hold the console, so PowerShell
// neither waits for it nor captures its output or exit code; cmd.exe running a batch file does.
// cmd.exe decodes batch files with the console code page, so paths come from the (UTF-16) environment.
const ACP_MCP_CALL_LAUNCHER = [
  "@echo off",
  "setlocal EnableExtensions DisableDelayedExpansion",
  'set "ELECTRON_RUN_AS_NODE=1"',
  "if not defined ONICODE_ACP_MCP_ENTRYPOINT goto packaged",
  '"%ONICODE_ACP_MCP_NODE%" "%ONICODE_ACP_MCP_ENTRYPOINT%" acp-mcp-call %*',
  "exit /b %errorlevel%",
  ":packaged",
  '"%ONICODE_ACP_MCP_NODE%" acp-mcp-call %*',
  "",
].join("\r\n");

const writeAcpMcpCallLauncher = Effect.fn("AcpAdapter.writeAcpMcpCallLauncher")(function* (
  stateDir: string,
) {
  if (!(yield* HostProcess.isWindows)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = `${stateDir}\\acp`;
  const launcherPath = `${dir}\\acp-mcp-call.cmd`;
  return yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFileString(launcherPath, ACP_MCP_CALL_LAUNCHER)),
    Effect.as(launcherPath),
    Effect.catch((error) =>
      Effect.logWarning("Could not write the ACP terminal tool launcher.", error).pipe(
        Effect.as(undefined),
      ),
    ),
  );
});
export function acpMcpContext(
  session: McpProviderSession.McpProviderSessionConfig | undefined,
  self: SelfInvocation,
  mcpOverHttp: boolean | undefined,
  callLauncher: string | undefined,
  onicodeDelivery: AcpOnicodeDelivery = "session",
): AcpMcpContext {
  if (session === undefined) {
    return { servers: [], acpServers: [], httpServers: [], onicodeDelivery };
  }
  // The agent uses one of the three lists whole, so the stdio servers go in each.
  const stdioServers: ReadonlyArray<EffectAcpSchema.McpServer> = McpProviderSession.stdioMcpServers(
    session,
  ).map(([serverName, server]) => ({
    name: serverName,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
  }));
  const plugin = onicodeDelivery === "plugin";
  // The user's servers never go in: code mode's hub serves them to scripts.
  // codex-acp 1.2.0 and pi-acp drop injected HTTP servers, so HTTP is opt-in per flavor.
  // On the plugin route the agent starts Onicode's server from its profile, never from the session.
  const onicodeStdio: ReadonlyArray<EffectAcpSchema.McpServer> = plugin
    ? []
    : [
        {
          name: "onicode",
          command: self.command,
          args: [...selfInvocationArgs(self, ["acp-mcp-bridge"])],
          env: [
            { name: "ELECTRON_RUN_AS_NODE", value: "1" },
            { name: "ONICODE_ACP_MCP_ENDPOINT", value: session.endpoint },
            { name: "ONICODE_ACP_MCP_AUTHORIZATION", value: session.authorizationHeader },
          ],
        },
      ];
  const onicodeAcp: ReadonlyArray<EffectAcpSchema.McpServer> = plugin
    ? []
    : [{ type: "acp", name: "onicode", serverId: "onicode" }];
  const onicodeHttp: ReadonlyArray<EffectAcpSchema.McpServer> = plugin
    ? []
    : [
        {
          type: "http",
          name: "onicode",
          url: session.endpoint,
          headers: [{ name: "Authorization", value: session.authorizationHeader }],
        },
      ];
  return {
    servers: [...onicodeStdio, ...stdioServers],
    acpServers: [...onicodeAcp, ...stdioServers],
    httpServers: mcpOverHttp === true ? [...onicodeHttp, ...stdioServers] : [],
    onicodeDelivery,
    mcpProviderSessionId: session.providerSessionId,
    ...(session.capabilities === undefined ? {} : { mcpCapabilities: session.capabilities }),
    endpoint: session.endpoint,
    authorization: session.authorizationHeader,
    processEnvironment: {
      // The thread id every process the agent starts inherits, so a tool run
      // from its shell can find its Onicode thread. Claude and Codex sessions set
      // the same variable (PortScanner.AGENT_THREAD_ENV; a string literal here
      // because this package cannot reach apps/server).
      ONICODE_THREAD_ID: session.threadId,
      ONICODE_ACP_MCP_ENDPOINT: session.endpoint,
      ONICODE_ACP_MCP_AUTHORIZATION: session.authorizationHeader,
      ONICODE_ACP_MCP_NODE: self.command,
      ...(self.entrypoint === undefined ? {} : { ONICODE_ACP_MCP_ENTRYPOINT: self.entrypoint }),
      ...(callLauncher === undefined ? {} : { ONICODE_ACP_MCP_CALL: callLauncher }),
    },
  };
}

/** One agent process's hold on port discovery, ended by its exit or its runtime closing. */
interface AcpAgentTracking {
  ended: boolean;
  release?: (() => void) | undefined;
}

function endAcpAgentTracking(tracking: AcpAgentTracking) {
  tracking.ended = true;
  tracking.release?.();
  tracking.release = undefined;
}

function acpMcpActivation(context: AcpMcpContext) {
  return {
    mcpServers: context.servers,
    acpMcpServers: context.acpServers,
    httpMcpServers: context.httpServers,
  };
}

function nativeThreadId(
  driver: ProviderDriverKind,
  thread: OrchestrationV2ProviderThread,
): Effect.Effect<string, ProviderAdapter.ProviderAdapterProtocolError> {
  const id = thread.nativeThreadRef?.nativeId;
  if (id === null || id === undefined || id.trim().length === 0) {
    return Effect.fail(
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: `Provider thread ${thread.id} is missing its ACP session id`,
      }),
    );
  }
  return Effect.succeed(id);
}

function makeProviderThread(input: {
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
  readonly itemIdentityVersion?: 2;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: input.driver,
      providerInstanceId: input.providerInstanceId,
      nativeThreadId: input.nativeThreadId,
    }),
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: input.driver,
      nativeId: input.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    contextUsage: null,
    nativeMetadata:
      input.itemIdentityVersion === undefined
        ? null
        : { itemIdentityVersion: input.itemIdentityVersion },
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/** Stop reasons where the agent ended without finishing. ACP asks clients to show refusals. */
export function acpUnfinishedStopMessage(
  stopReason: EffectAcpSchema.StopReason | null | undefined,
): string | undefined {
  switch (stopReason) {
    case "refusal":
      return "The agent refused this request. The agent's next turn won't include this message or its reply.";
    case "max_tokens":
      return "The agent stopped because its reply reached the output token limit.";
    case "max_turn_requests":
      return "The agent stopped because it reached its request limit for this turn.";
    default:
      return undefined;
  }
}

function appendToolContentText(content: unknown, text: string): unknown[] {
  const next: unknown[] = Array.isArray(content) ? [...content] : [];
  const last = unknownRecord(next.at(-1));
  const lastContent = unknownRecord(last?.content);
  if (
    last?.type === "content" &&
    lastContent?.type === "text" &&
    typeof lastContent.text === "string"
  ) {
    next[next.length - 1] = {
      ...last,
      content: { ...lastContent, text: `${lastContent.text}${text}` },
    };
  } else {
    next.push({ type: "content", content: { type: "text", text } });
  }
  return next;
}

// Claims live until the turn ends; past this, recovered screenshots keep their details only.
const MAX_RECOVERED_IMAGE_CHARS_PER_TURN = 32 * 1024 * 1024;

function withinRecoveredImageBudget(
  context: Pick<ActiveAcpTurn, "recoveredImageChars">,
  output: unknown,
): unknown {
  const chars = toolOutputImages(output).reduce(
    (total, image) => total + (image.data?.length ?? 0),
    0,
  );
  if (chars === 0) return output;
  if (context.recoveredImageChars + chars > MAX_RECOVERED_IMAGE_CHARS_PER_TURN) {
    return omitToolOutputImageData(output);
  }
  context.recoveredImageChars += chars;
  return output;
}

function acpMcpToolCallOutput(rawOutput: unknown): unknown {
  const record = unknownRecord(rawOutput);
  if (record === undefined) return rawOutput;
  if (!("result" in record) && !("error" in record)) return rawOutput;
  const result = unknownRecord(record.result);
  const resultOutput = result === undefined ? undefined : mcpToolResultOutput(result);
  const errorMessage = unknownRecord(record.error)?.message;
  if (typeof errorMessage !== "string") {
    return resultOutput ?? rawOutput;
  }
  return resultOutput === undefined
    ? { error: errorMessage }
    : { error: errorMessage, result: resultOutput };
}

function nonEmptyText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function decodeByteText(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((entry) => typeof entry === "number" && Number.isInteger(entry))) {
    return undefined;
  }
  try {
    const text = new TextDecoder().decode(Uint8Array.from(value as number[]));
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

function textFromUnknown(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  const fromBytes = decodeByteText(value);
  if (fromBytes !== undefined) {
    return fromBytes;
  }
  if (Array.isArray(value)) {
    const parts = value.flatMap((entry) => {
      const text = textFromUnknown(entry);
      return text === undefined || text.length === 0 ? [] : [text];
    });
    return parts.length === 0 ? undefined : parts.join("\n");
  }
  const record = unknownRecord(value);
  if (record === undefined) {
    return undefined;
  }
  for (const key of [
    "output_for_prompt",
    "stdout",
    "stderr",
    "output",
    "combinedOutput",
    "combined_output",
    "content",
    "text",
    "message",
  ]) {
    const direct = record[key];
    if (typeof direct === "string" && direct.length > 0) {
      const stderr = key === "stdout" ? record.stderr : undefined;
      if (typeof stderr === "string" && stderr.length > 0) {
        return direct.endsWith("\n") ? `${direct}${stderr}` : `${direct}\n${stderr}`;
      }
      return direct;
    }
    const decoded = decodeByteText(direct);
    if (decoded !== undefined) {
      return decoded;
    }
    const text = textFromUnknown(direct);
    if (text !== undefined && text.length > 0) {
      return text;
    }
  }
  const result = unknownRecord(record.Result) ?? unknownRecord(record.result);
  if (result !== undefined) {
    return textFromUnknown(result);
  }
  return undefined;
}

function commandExitCode(value: unknown): number | undefined {
  const record = unknownRecord(value);
  for (const key of ["exitCode", "exit_code", "code"]) {
    const candidate = record?.[key];
    if (typeof candidate === "number" && Number.isInteger(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Mid-stream Grok Bash re-reports carry exit_code 0 while still in progress;
 * interrupted tools must not retain that stale success code.
 */
function acpProjectedCommandExitCode(
  status: "pending" | "running" | "waiting" | "completed" | "failed" | "interrupted",
  rawOutput: unknown,
): number | undefined {
  if (status !== "completed" && status !== "failed") {
    return undefined;
  }
  return commandExitCode(rawOutput);
}

function structuredFileChanges(toolCall: AcpToolCallState) {
  const content = toolCall.data.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((entry) => {
    const diff = unknownRecord(entry);
    if (diff?.type !== "diff" || !Array.isArray(diff.changes)) return [];
    return diff.changes.flatMap((candidate) => {
      const change = unknownRecord(candidate);
      const operation = typeof change?.operation === "string" ? change.operation.trim() : "";
      const path = typeof change?.path === "string" ? change.path.trim() : "";
      if (operation.length === 0 || path.length === 0) return [];
      const oldPath = typeof change?.oldPath === "string" ? change.oldPath.trim() : "";
      const fileType = typeof change?.fileType === "string" ? change.fileType.trim() : "";
      const mimeType = typeof change?.mimeType === "string" ? change.mimeType.trim() : "";
      return [
        {
          operation,
          path,
          ...(oldPath.length === 0 ? {} : { oldPath }),
          ...(fileType.length === 0 ? {} : { fileType }),
          ...(mimeType.length === 0 ? {} : { mimeType }),
        },
      ];
    });
  });
}

// Bound diff search to protect the event loop; empty-sided diffs need no search.
const ACP_V1_DIFF_MAX_EDITS = 1_000;

function acpToolCallDiffs(content: unknown) {
  if (!Array.isArray(content)) return [];
  return content.flatMap((entry) => {
    const diff = unknownRecord(entry);
    return diff?.type === "diff" ? [diff] : [];
  });
}

function acpDiffOperation(diff: Record<string, unknown> | undefined, fileName: string) {
  if (
    typeof diff?.path !== "string" ||
    diff.path.trim() !== fileName ||
    typeof diff.newText !== "string" ||
    diff.patch
  )
    return undefined;
  // ACP v1 omits oldText or sends null for a new file. An empty string is an existing file.
  return diff.oldText === null || diff.oldText === undefined ? "create" : "edit";
}

// A snippet has no known location, so keep its recorded text without line numbers.
function acpToolCallSnippetEdit(diff: Record<string, unknown> | undefined) {
  if (diff === undefined || unknownRecord(diff.patch)?.format !== "snippet") return undefined;
  return typeof diff.oldText === "string" && typeof diff.newText === "string"
    ? { oldStr: diff.oldText, newStr: diff.newText }
    : undefined;
}

/**
 * No preview when a flavor marked a diff `omitted` (too large) or `snippet` (line unknown);
 * the checkpoint diff shows it.
 */
function acpToolCallDiffUnpreviewable(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some((entry) => {
      const format = unknownRecord(unknownRecord(entry)?.patch)?.format;
      return format === "omitted" || format === "snippet";
    })
  );
}

export function acpToolCallDiffPatch(content: unknown): string | undefined {
  if (!Array.isArray(content) || acpToolCallDiffUnpreviewable(content)) {
    return undefined;
  }
  const diffs = acpToolCallDiffs(content);
  const patches = diffs.flatMap((diff): ReadonlyArray<{ text: string; path?: string }> => {
    const patch = unknownRecord(diff.patch);
    if (typeof patch?.text === "string") {
      const change =
        Array.isArray(diff.changes) && diff.changes.length === 1
          ? unknownRecord(diff.changes[0])
          : undefined;
      if (
        patch.format === "git_patch" &&
        patch.text.trimStart().startsWith("@@ ") &&
        typeof change?.path === "string"
      ) {
        const oldPath = typeof change.oldPath === "string" ? change.oldPath : change.path;
        const before = change.operation === "add" ? "/dev/null" : JSON.stringify(`a/${oldPath}`);
        const after =
          change.operation === "delete" ? "/dev/null" : JSON.stringify(`b/${change.path}`);
        return [
          {
            text: `diff --git ${JSON.stringify(`a/${oldPath}`)} ${JSON.stringify(`b/${change.path}`)}\n--- ${before}\n+++ ${after}\n${patch.text.trimStart()}`,
          },
        ];
      }
      return [{ text: patch.text }];
    }
    if (typeof diff.path !== "string" || typeof diff.newText !== "string") return [];
    const oldText = typeof diff.oldText === "string" ? diff.oldText : undefined;
    const structured = structuredPatch(
      oldText === undefined ? "/dev/null" : diff.path,
      diff.path,
      oldText ?? "",
      diff.newText,
      undefined,
      undefined,
      {
        context: 3,
        maxEditLength: oldText && diff.newText ? ACP_V1_DIFF_MAX_EDITS : Number.POSITIVE_INFINITY,
      },
    );
    if (structured === undefined || structured.hunks.length === 0) return [];
    const text = formatPatch(structured, FILE_HEADERS_ONLY);
    // ACP v1 marks a new file only by omitting oldText; parsers need Git's mode line to show it.
    return oldText === undefined
      ? [
          {
            text: `diff --git ${JSON.stringify(`a/${diff.path}`)} ${JSON.stringify(`b/${diff.path}`)}\nnew file mode 100644\n${text}`,
          },
        ]
      : [{ text, path: diff.path }];
  });
  // Diff parsers split at Git headers once one exists, so every section then needs its own.
  const hasGitHeader = patches.some(({ text }) => /^diff --git /m.test(text));
  return patches.length === 0
    ? undefined
    : patches
        .map(({ text, path }, index) => {
          const section =
            hasGitHeader && path !== undefined
              ? `diff --git ${JSON.stringify(`a/${path}`)} ${JSON.stringify(`b/${path}`)}\n${text}`
              : text;
          return index < patches.length - 1 && !section.endsWith("\n") ? `${section}\n` : section;
        })
        .join("\n");
}

function resolvedPathInfo(
  toolCall: AcpToolCallState,
): { readonly path: string; readonly fromQuery: boolean } | undefined {
  const locations = toolCall.data.locations;
  if (Array.isArray(locations)) {
    for (const location of locations) {
      const path = unknownRecord(location)?.path;
      if (typeof path === "string" && path.trim().length > 0) {
        return { path, fromQuery: false };
      }
    }
  }
  const rawInput = unknownRecord(toolCall.data.rawInput);
  for (const key of [
    "path",
    "filePath",
    "file_path",
    "Path",
    "AbsolutePath",
    "absolute_path",
    "url",
  ]) {
    const candidate = rawInput?.[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return { path: candidate, fromQuery: false };
    }
  }
  for (const key of ["query", "pattern"]) {
    const candidate = rawInput?.[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return { path: candidate.trim(), fromQuery: true };
    }
  }
  return undefined;
}

function pathFromToolCall(toolCall: AcpToolCallState): string | undefined {
  return resolvedPathInfo(toolCall)?.path.trim();
}

function acpBackendWebSearch(
  rawInput: Record<string, unknown> | undefined,
  rawOutput: unknown,
  title?: string | null,
):
  | { readonly query: string | undefined; readonly results: OrchestrationV2WebSearchResult[] }
  | undefined {
  const variant = typeof rawInput?.variant === "string" ? rawInput.variant.toLowerCase() : "";
  const rawOutputRecord = unknownRecord(rawOutput);
  const action = unknownRecord(rawOutputRecord?.action);
  const isWebSearchTitle =
    /^\s*(?:web search|search the web|(?:run(?:ning)?\s+)?(?:web_search|search_web)\s*$)/iu.test(
      title ?? "",
    );
  const isWebSearchVariant = [
    "xsearch",
    "websearch",
    "web_search",
    "search_web",
    "web-search",
  ].includes(variant);
  if (!isWebSearchVariant && action?.type !== "search" && !isWebSearchTitle) {
    return undefined;
  }
  let args: Record<string, unknown> | undefined;
  if (typeof rawOutputRecord?.input === "string") {
    try {
      args = unknownRecord(JSON.parse(rawOutputRecord.input));
    } catch {
      args = undefined;
    }
  }
  const argsText = Object.entries(args ?? {})
    .filter(([, value]) => typeof value === "string" || typeof value === "number")
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
  const query = [
    action?.query,
    args?.query,
    rawInput?.query,
    rawInput?.search_query,
    rawInput?.q,
    argsText,
  ]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)
    ?.trim();
  const urls = new Set<string>();
  for (const source of Array.isArray(action?.sources) ? action.sources : []) {
    const url = unknownRecord(source)?.url;
    if (typeof url === "string" && url.trim().length > 0) urls.add(url.trim());
  }
  if (urls.size === 0) {
    for (const match of textFromUnknown(rawOutput)?.matchAll(/https?:\/\/[^\s<>"]+/gu) ?? []) {
      urls.add(trimCitationUrl(match[0]));
    }
  }
  return { query, results: [...urls].map((url) => ({ url })) };
}

// Prose citations end in punctuation or a closing bracket that is not part of the URL.
function trimCitationUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const trimmed = url.replace(/[.,;:]+$/u, "");
    const close = trimmed.at(-1);
    const open = close === ")" ? "(" : close === "]" ? "[" : undefined;
    if (open && close && trimmed.split(open).length < trimmed.split(close).length) {
      url = trimmed.slice(0, -1);
    } else if (trimmed === url) {
      return url;
    } else {
      url = trimmed;
    }
  }
}

function providerRequestKind(kind: string | "unknown"): ProviderRequestKind {
  switch (kind) {
    case "execute":
      return "command";
    case "read":
    case "search":
    case "fetch":
      return "file-read";
    case "edit":
    case "delete":
    case "move":
      return "file-change";
    default:
      return "command";
  }
}

function toolStatus(
  status: AcpToolCallState["status"],
): "pending" | "running" | "waiting" | "completed" | "failed" {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "pending":
      return "pending";
    case "requiresAction":
      return "waiting";
    default:
      return "running";
  }
}

type ProjectedToolStatus = ReturnType<typeof toolStatus> | "interrupted";

/**
 * Some agents answer Stop's `session/cancel` by failing the tools and subagents
 * that were running (Kiro: "Tool execution was cancelled by the user."). After
 * Stop, a failure is shown as the interruption it was.
 */
function stoppedToolStatus(
  turn: Pick<ActiveAcpTurn, "interrupted">,
  tool: AcpToolCallState,
): "interrupted" | undefined {
  return turn.interrupted && tool.status === "failed" ? "interrupted" : undefined;
}

function resolveProjectedRunCodeToolStatus(input: {
  readonly baseStatus: ProjectedToolStatus;
  readonly explicitStoppedStatus?: "interrupted" | undefined;
  readonly runCodeStopped?: boolean;
  readonly runCodeStatus?: RunCodeItemStatus | undefined;
}): ProjectedToolStatus {
  if (input.explicitStoppedStatus !== undefined) return input.explicitStoppedStatus;
  if (input.runCodeStopped) return "interrupted";
  if (input.baseStatus === "failed") {
    return input.runCodeStatus === "interrupted" ? "interrupted" : "failed";
  }
  return input.runCodeStatus ?? input.baseStatus;
}

function nodeStatus(status: ProjectedToolStatus): OrchestrationV2ExecutionNode["status"] {
  return status === "pending" ? "running" : status;
}

function completedAtForStatus(status: ProjectedToolStatus, now: DateTime.Utc): DateTime.Utc | null {
  return status === "completed" || status === "failed" || status === "interrupted" ? now : null;
}

// Copilot advertises URL ids such as `https://agentclientprotocol.com/protocol/session-modes#plan`.
function isAcpPlanModeId(id: string): boolean {
  const name = id.slice(id.lastIndexOf("#") + 1);
  return name === "plan" || name === "architect";
}

function withExtraOptions(
  options: ReadonlyArray<ProviderApprovalOption> | undefined,
  extra: ReadonlyArray<ProviderApprovalOption> | undefined,
): ReadonlyArray<ProviderApprovalOption> | undefined {
  if (extra === undefined || extra.length === 0) return options;
  const base = options ?? [];
  const at = base.findIndex((option) => option.decision === "accept") + 1;
  return [...base.slice(0, at), ...extra, ...base.slice(at)];
}

function selectPermissionOptionId(
  request: EffectAcpSchema.RequestPermissionRequest,
  decision: Exclude<ProviderApprovalDecision, "cancel">,
): string | undefined {
  const optionIdOfKind = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.find((option) => option.kind === kind)?.optionId;
  if (decision === "acceptForSession") {
    // Agents may offer only allow_once, and answering "cancelled" would stop the turn the user approved.
    return optionIdOfKind("allow_always") ?? optionIdOfKind("allow_once");
  }
  return optionIdOfKind(decision === "accept" ? "allow_once" : "reject_once");
}

// Prefer allow-once; allow-always can persist beyond the session.
function selectAutoApprovedPermissionOption(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  return (
    selectPermissionOptionId(request, "accept") ??
    selectPermissionOptionId(request, "acceptForSession")
  );
}

const ACP_FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
const ACP_FENCE_CLOSE_RE = /^(`{3,}|~{3,})[ ]*$/;
const ACP_LIST_MARKER_RE = /^(?:[-*+]|\d{1,9}[.)])(?= |$)/;

// CommonMark tab stops are 4 columns; only indentation reads them, so expanding all is safe.
function expandAcpTabs(line: string) {
  if (!line.includes("\t")) return line;
  let expanded = "";
  for (const ch of line) expanded += ch === "\t" ? " ".repeat(4 - (expanded.length % 4)) : ch;
  return expanded;
}

const spacesFrom = (line: string, column: number) => {
  let end = column;
  while (line[end] === " ") end += 1;
  return end - column;
};

type AcpMarkdownContainer =
  | { readonly kind: "quote" }
  | { readonly kind: "list"; readonly contentColumn: number };

/**
 * Returns true when unnamed streaming ACP text ends inside an unclosed code fence or inline code
 * span, where splitting the message before a new tool call would break the Markdown.
 */
export function acpUnnamedTextEndsInsideCode(text: string): boolean {
  // Open block quotes and list items, outermost first. A fence ends with the one it opened in.
  let containers: Array<AcpMarkdownContainer> = [];
  let fence: {
    readonly char: string;
    readonly length: number;
    readonly depth: number;
  } | null = null;
  let inlineCodeTicks = 0;

  const lines = text.split(/\r?\n/);
  // A trailing newline starts a line that has not streamed yet, so it ends no container.
  if (lines.at(-1) === "") lines.pop();
  for (const rawLine of lines) {
    const line = expandAcpTabs(rawLine);
    let column = 0;
    let matched = 0;
    for (const container of containers) {
      const indent = spacesFrom(line, column);
      if (container.kind === "quote") {
        if (indent > 3 || line[column + indent] !== ">") break;
        column += indent + 1;
        if (line[column] === " ") column += 1;
      } else {
        // A blank line continues the item; text must reach its content column.
        if (column + indent < line.length && column + indent < container.contentColumn) break;
        column = Math.min(container.contentColumn, line.length);
      }
      matched += 1;
    }

    if (fence !== null) {
      if (matched >= fence.depth) {
        const indent = spacesFrom(line, column);
        const close = indent > 3 ? null : ACP_FENCE_CLOSE_RE.exec(line.slice(column + indent));
        if (close !== null && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
          fence = null;
          inlineCodeTicks = 0;
        }
        continue;
      }
      fence = null;
    }

    containers = containers.slice(0, matched);
    while (true) {
      const start = column + spacesFrom(line, column);
      if (start - column > 3) break;
      if (line[start] === ">") {
        containers.push({ kind: "quote" });
        column = start + 1;
        if (line[column] === " ") column += 1;
        continue;
      }
      const marker = ACP_LIST_MARKER_RE.exec(line.slice(start));
      if (marker === null) break;
      const markerEnd = start + marker[0].length;
      const gap = spacesFrom(line, markerEnd);
      // An empty item, or one whose text is indented code, starts one column after its marker.
      const contentColumn = markerEnd + (gap > 4 || markerEnd + gap === line.length ? 1 : gap);
      containers.push({ kind: "list", contentColumn });
      column = Math.min(contentColumn, line.length);
    }

    const indent = spacesFrom(line, column);
    if (column + indent === line.length) {
      inlineCodeTicks = 0;
      continue;
    }
    const open = indent > 3 ? null : ACP_FENCE_OPEN_RE.exec(line.slice(column + indent));
    if (open !== null && (open[1]![0] === "~" || !open[2]!.includes("`"))) {
      fence = { char: open[1]![0]!, length: open[1]!.length, depth: containers.length };
      inlineCodeTicks = 0;
      continue;
    }

    for (let index = 0; index < line.length;) {
      const ch = line[index]!;
      if (inlineCodeTicks === 0 && ch === "\\") {
        index += 2;
        continue;
      }
      if (ch !== "`") {
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < line.length && line[end] === "`") end += 1;
      const runLength = end - index;
      if (inlineCodeTicks === 0) inlineCodeTicks = runLength;
      else if (runLength === inlineCodeTicks) inlineCodeTicks = 0;
      index = end;
    }
  }

  return fence !== null || inlineCodeTicks > 0;
}

interface ActiveTextSegment {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
  sourceMessageId: string | null;
  text: string;
  // The running node and first text have been emitted.
  emitted: boolean;
  // Text changed since the last emission; a delayed flush is scheduled.
  dirty: boolean;
  finalAnswer?: boolean;
  interrupted?: boolean;
  completedAt: DateTime.Utc | null;
}

interface ActiveTextStream {
  current: ActiveTextSegment | null;
  nextSegment: number;
  readonly closedNamedSegments: Map<string, ActiveTextSegment>;
}

interface AcpNativeBuildConfiguration {
  readonly modeId?: string;
  readonly configOptions: ReadonlyArray<{ readonly id: string; readonly value: string }>;
}

/** The app context a prompt offered, committed once the agent accepts that prompt. */
interface AcpPromptAppContext {
  readonly entries: ReadonlyArray<AcpAppContextEntry>;
  readonly offered: ReadonlyMap<string, string> | undefined;
  readonly before: ReadonlyMap<string, string> | undefined;
  readonly compactionMarker: symbol | undefined;
  readonly sequence: number;
  readonly delivered: Effect.Effect<void> | undefined;
}

export type AcpNativeMessageDeliveryState = "delivered" | "deleted" | "queued" | "unknown";

export interface AcpPromptSteerDeliveryWatcher {
  /**
   * Number of post-turn-start user prompts already delivered into the agent's conversation
   * history (monotonic, >= 0), or `undefined` when native delivery state is unavailable.
   */
  readonly readDeliveredCount: Effect.Effect<number | undefined>;
  /**
   * Resolves an ambiguous native inbox delete by native message identity without relying on
   * inbox absence alone (for example, Antigravity's `read.json` receipt and `<id>.json` payload).
   */
  readonly inspectNativeMessageState?: (
    nativeMessageId: string,
  ) => Effect.Effect<AcpNativeMessageDeliveryState>;
  /** 0-based first trajectory step index for this turn, used to bound local HTTP trajectory reads. */
  readonly turnStartStepIndex?: number;
}

export interface AcpSteerNowUncertainDelete {
  readonly index: number;
  readonly nativeMessageId?: string;
}

export interface AcpSteerNowBackgroundSnapshot {
  readonly hasBackgroundWork: boolean;
  readonly hasPendingUserRequest?: boolean;
  readonly backgroundToolCallIds: ReadonlySet<string>;
  readonly subagentToolCallIds: ReadonlySet<string>;
}

export type AcpSteerNowBeforeCancelResult =
  | {
      readonly status: "proceed";
      readonly deletedSelection?: {
        readonly totalFound: number;
        readonly deletedIndices: ReadonlyArray<number>;
      };
      /** Frozen inbox groups whose DeleteAgentMessage RPC timed out or failed ambiguously. */
      readonly uncertainDeletes?: ReadonlyArray<AcpSteerNowUncertainDelete>;
      /** True when only a subset was deleted so we re-queue deleted steers without cancelling newer work. */
      readonly skipCancel?: boolean;
      /** Re-checked right before `session/cancel`; returning false skips cancel and re-queues deleted steers. */
      readonly confirmBeforeCancel?: () => Effect.Effect<boolean>;
    }
  | {
      readonly status: "already_delivered" | "deferred_background" | "unavailable";
      readonly uncertainDeletes?: ReadonlyArray<AcpSteerNowUncertainDelete>;
    };

export type AcpSteerNowCancelOutcome =
  | "interrupted"
  | "already_delivered"
  | "deferred_background"
  | "unavailable";

export interface AcpSteerNowContext {
  readonly threadId: ThreadId;
  readonly sessionId: string;
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly turnStartStepIndex: number | undefined;
  readonly getBackgroundState: Effect.Effect<AcpSteerNowBackgroundSnapshot>;
  /**
   * Cancels the active prompt via `session/cancel` without ending the turn, then re-sends
   * unconfirmed pending steers after `beforeCancel` confirms they were removed from the agent's queue.
   */
  readonly cancelPromptAndResendPendingSteers: (
    beforeCancel: (expectedInboxCount: number) => Effect.Effect<AcpSteerNowBeforeCancelResult>,
  ) => Effect.Effect<AcpSteerNowCancelOutcome>;
}

export interface AcpPromptSteerBoundary {
  /**
   * Called synchronously under the runtime lock when a user prompt-steer is queued on an active
   * turn, before the follow-up `session/prompt` is dispatched.
   */
  readonly onSteerQueued: (input: {
    readonly previousPromptSettled: boolean;
    readonly hasPendingSteers: boolean;
    readonly hasAssistantReply: boolean;
  }) => "finalize_prior_reply" | "defer" | "none";
  /** Called for each root-session update before projection. */
  readonly onSessionUpdate: (input: {
    readonly notification: EffectAcpSchema.SessionNotification;
    readonly ingestsOutput: boolean;
    readonly hasPendingSteers: boolean;
    readonly hasCompletedPreSteerReply: boolean;
    readonly hasCompletedPreSteerBoundary?: boolean;
    readonly hasOpenForegroundTools?: boolean;
    readonly isForegroundToolUpdate?: boolean;
    readonly isKnownToolCall: boolean;
  }) =>
    | "mark_reply_complete"
    | "mark_tool_boundary"
    | "release_deferred"
    | "finalize_reply"
    | "none";
  /**
   * Called for a root-session `session/request_permission` before emitting its question or approval item.
   * Return `"release_deferred"` to flush a watcher-confirmed steer or fall back to heuristic release,
   * `"sync_delivery"` to flush only when the native delivery watcher confirms delivery, or `"none"` to ignore.
   */
  readonly onPermissionRequest?: (input: {
    readonly request: EffectAcpSchema.RequestPermissionRequest;
    readonly hasPendingSteers: boolean;
    readonly hasCompletedPreSteerReply: boolean;
    readonly hasCompletedPreSteerBoundary?: boolean;
    readonly isKnownToolCall: boolean;
  }) => "release_deferred" | "sync_delivery" | "none";
  /** Called before emitting a non-permission user-input request (e.g. `elicitation/create`). */
  readonly onUserInputRequest?: (input: {
    readonly hasPendingSteers: boolean;
    readonly hasCompletedPreSteerReply: boolean;
    readonly hasCompletedPreSteerBoundary?: boolean;
  }) => "release_deferred" | "none";
  /** Called when one or more deferred steers are released at the start of their answer. */
  readonly onSteerReleased?: () => void;
  /** Called when the adapter learns another provider reply is pending or resuming. */
  readonly onReplyResumed?: () => void;
}

interface PendingPromptSteer {
  readonly messageId: MessageId;
  readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
  readonly appContext: AcpPromptAppContext | undefined;
  /** Commits this steer's app context once, guarded by session delivery generation. */
  readonly recordAppContextDelivery: Effect.Effect<void>;
  /** Rolls back this steer's offered app context if it is abandoned or left unconfirmed. */
  readonly rollbackAppContext: () => void;
  /** 1-based ordinal of post-turn-start prompts in this turn expected for this steer. */
  expectedUserInputOrdinal: number;
  /** Bumped when Send now takes ownership of resending this steer so older error callbacks ignore it. */
  resendGeneration: number;
  /** Completes once any attempt of this steer has been dispatched onto the wire. */
  readonly dispatched: Deferred.Deferred<void, never>;
  /** Dispatch signal for the current attempt; cleared when an attempt errors. */
  attemptDispatched: Deferred.Deferred<void, never> | null;
  pendingEmitted: boolean;
  deliveryConfirmed: boolean;
  deliveryConfirmedAt: number | null;
  /** True when a DeleteAgentMessage RPC timed out ambiguously; disables unverified completed fallback. */
  deleteAttemptedUncertain: boolean;
  /** Native inbox message ID for an ambiguous delete, used to reconcile delivery vs deletion by identity. */
  uncertainDeleteNativeMessageId: string | null;
  released: boolean;
}

interface ActiveAcpTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly startedAt: DateTime.Utc;
  readonly completed: Deferred.Deferred<void, never>;
  readonly itemOrdinals: Map<string, number>;
  readonly outgoingPrompt?: ReadonlyArray<EffectAcpSchema.ContentBlock> | undefined;
  appContextOffered?: ReadonlyMap<string, string> | undefined;
  readonly appContextCommittedSequence: Map<string, number>;
  appContextSequence: number;
  consumedPromptMessageId?: string;
  readonly user: ActiveTextStream;
  readonly assistant: ActiveTextStream;
  readonly reasoning: ActiveTextStream;
  /** Assistant segments closed since the last tool call: the replies that end the turn. */
  readonly closingAssistantSegments: Array<ActiveTextSegment>;
  providerRetry?:
    | {
        readonly id: TurnItemId | undefined;
        readonly failure: OrchestrationV2ProviderFailure;
        readonly retry: OrchestrationV2ProviderRetry;
        readonly startedAt: DateTime.Utc;
        readonly itemOrdinal: number;
      }
    | undefined;
  recoveredProviderRetries?: number;
  contextUsage: ThreadTokenUsageSnapshot | null;
  nativeMetadata: OrchestrationV2ProviderThreadNativeMetadata | null;
  readonly tools: Map<string, AcpToolCallState & { readonly backgroundCommandTaskId?: string }>;
  /** Confirmed Onicode MCP tool outputs keyed by `${toolCallId}\0${tool}\0${inputHash}`. */
  readonly claimedToolResults: Map<string, unknown>;
  /** Image characters recovered into `claimedToolResults` this turn. */
  recoveredImageChars: number;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys that already drained a recorded MCP result. */
  readonly drainedToolResultKeys: Set<string>;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys that reached terminal failure and must never do input-only recovery. */
  readonly blockedInputRecoveryKeys: Set<string>;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys already tried for input-only recovery. */
  readonly attemptedInputRecoveryKeys: Set<string>;
  /** Tools the agent failed after Stop; later updates keep them interrupted. */
  readonly stoppedToolCallIds: Set<string>;
  readonly toolUpdatesSkipped: Map<string, number>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  readonly subagents: Map<string, ActiveAcpSubagent>;
  readonly subagentsBySessionId: Map<string, ActiveAcpSubagent>;
  readonly pendingSubagentNotifications: Map<string, Array<EffectAcpSchema.SessionNotification>>;
  readonly toolCallIdsByBackgroundTaskId: Map<string, string>;
  /** Command ACKs register null; terminal results wait here for prompt settlement. */
  readonly backgroundCommands: Map<
    string,
    { readonly status: "completed" | "failed"; readonly output?: string } | null
  >;
  readonly persistentBackgroundTaskIds: Set<string>;
  readonly unawaitedToolCallIds: Set<string>;
  /** Monitor end notices lack output; wait for hydration or the safety timeout. */
  readonly awaitingBackgroundHydration: Set<string>;
  readonly pendingInjectedReport: Set<string>;
  /** Reports can precede monitor end notices; consume their completion marker without re-arming. */
  earlyInjectedReportObserved: boolean;
  readonly plans: Map<
    string,
    {
      readonly id: OrchestrationV2PlanArtifact["id"];
      readonly startedAt: DateTime.Utc;
      /** The turn that first reported the plan; later turns update its rows. */
      readonly origin: {
        readonly runId: ActiveAcpTurn["input"]["runId"];
        readonly rootNodeId: ActiveAcpTurn["input"]["rootNodeId"];
        readonly providerThreadId: ActiveAcpTurn["input"]["providerThread"]["id"];
        readonly providerTurnId: ActiveAcpTurn["providerTurnId"];
        readonly nativeItemId: string;
        readonly ordinal: number;
      };
      latest: OrchestrationV2PlanArtifact | null;
    }
  >;
  interrupted: boolean;
  finalized: boolean;
  terminalEmitted: boolean;
  finalizedStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
  /** Agent exits counted at the finalization claim; a later one means it exited mid-finish. */
  finalizedAtRuntimeExit: number | null;
  promptSettled: boolean;
  promptSettledStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
  workAccepted: boolean;
  /** Settles with the turn's latest prompt; a prompt-steer replaces a settled one. */
  promptWireSettled: Deferred.Deferred<void, never>;
  /** Opens on the first dispatch of the current unsettled prompt or its replacement. */
  promptDispatched: Deferred.Deferred<void, never>;
  /** Opens once the turn's initial prompt has entered `runtime.prompt` (or immediately on continuation turns). */
  readonly initialPromptEntered: Deferred.Deferred<void, never>;
  /** Frees the runtime for the next prompt while the agent still holds this one's response. */
  foregroundIdle: Deferred.Deferred<void>;
  /** Counts the turn's prompts; only the latest one settles the turn. */
  promptSequence: number;
  /** Prompt sequences whose `session/prompt` RPC has not yet settled on the wire. */
  readonly livePromptWireSequences: Set<number>;
  /** Prompt sequences with a live native `session/prompt` RPC currently open on the wire. */
  readonly activeNativePromptSequences: Set<number>;
  /** Active -32603 retry gates keyed by promptSequence so later steers cannot overtake a retrying steer. */
  readonly pendingSteerRetryGates: Map<number, Deferred.Deferred<void, never>>;
  /** Steer dispatch attempts currently between gate release and `runtime.prompt` wire dispatch. */
  readonly pendingSteerDispatchAttempts: Set<Deferred.Deferred<void, never>>;
  /** Records the latest prompt's notes as delivered, once: on its idle release or its own response. */
  recordPromptDelivery: Effect.Effect<void>;
  /** Number of automatic resumes sent after resumable outcome failures on this turn. */
  outcomeResumes: number;
  /** Consecutive network resumes since the last verified model or completed tool progress. */
  networkResumes: number;
  /** Total automatic network resumes spent across this turn. */
  networkResumesSpentTotal: number;
  /** Whether verified progress has lifted the turn's initial `remainingNetworkRetries` cap. */
  networkProgressReset: boolean;
  /** Prompt sequence in which a non-compaction tool call most recently reached `completed`. */
  promptCompletedToolSequence: number;
  /** Automatic resumes sent after permission-denial turn aborts on this turn. */
  permissionDenyResumes: number;
  /** Set after a `reject_once` response until subsequent planner output arrives in the same prompt. */
  deniedPermissionInPrompt: {
    readonly promptSequence: number;
    readonly source: "policy" | "user";
  } | null;
  /** Set after an explicit user `Cancel` on a permission card until planner output arrives. */
  cancelledPermissionInPrompt: number | null;
  outcomeResumeFiber: Fiber.Fiber<void> | undefined;
  /** Clock millis just before `session/prompt` was handed to the runtime. */
  promptSentAt: number | null;
  /** Completed when an update after dispatch matches `cancelAfterPromptStarts.isStart`. */
  readonly promptStarted: Deferred.Deferred<void, never>;
  promptUsage: EffectAcpSchema.Usage | undefined;
  backgroundFinalizeGeneration: number;
  unsettledReplyVerifyGeneration: number;
  unsettledReplyVerifyFiber: Fiber.Fiber<void> | undefined;
  /** `replyEndsWithUsageUpdate`: output arrived and its closing `usage_update` has not. */
  replyOpen: boolean;
  /** Model output (thought/text/plan/new tool call) arrived since the last `usage_update`. */
  sawModelOutputSinceUsage: boolean;
  /** Non-empty assistant message text arrived since the last `usage_update`. */
  sawAssistantTextSinceUsage: boolean;
  /** A new tool call or plan update arrived since the last `usage_update`. */
  sawNewToolCallOrPlanSinceUsage: boolean;
  /** The most recent `usage_update` closed a reply with assistant text and no new tool/plan call. */
  lastReplyEndedWithoutToolCall: boolean;
  /** The most recent `usage_update` closed a reply with model output and no new tool/plan call. */
  lastUsageHadModelOutputWithoutToolCall: boolean;
  /** Clock millis when the current open-reply deferred-finalize quiet wait began. */
  deferredQuietWaitStartedAt: number | null;
  /** The agent's own id for this turn's prompt, from `forkFromTurn.nativeTurnId`. */
  nativePromptId: string | undefined;
  /** Clock millis of the prompt's last progress, for `promptInactivityTimeout`. */
  lastProgressAt: number;
  lastBackgroundProgressTokens: ReadonlyArray<string> | undefined;
  inactivityWatchdog: Fiber.Fiber<void> | undefined;
  /** The concrete model the session reported running this turn. */
  executedModel: string | undefined;
  inactivityOutcomeCheck: AcpPromptOutcomeCheck | undefined;
  /** Whether the prompt currently watched by the inactivity watchdog is the turn's initial prompt. */
  inactivityPromptIsInitial: boolean;
  /** The outcome check of the turn's first prompt, which later prompt-steers build on. */
  turnOutcomeCheck: AcpPromptOutcomeCheck | undefined;
  /** Per-turn steer boundary classifier supplied by `flavor.promptSteerBoundary`. */
  readonly steerBoundary: AcpPromptSteerBoundary | undefined;
  /** Prompt-steers deferred until the agent finishes its prior reply and starts answering them. */
  readonly pendingPromptSteers: Array<PendingPromptSteer>;
  /**
   * Step completed by `steerBoundary` while deferred steers are pending, with its assistant reply
   * when it wrote one; a tool-only step has none.
   */
  completedPreSteerStep: { readonly reply: ActiveTextSegment | null } | null;
  /**
   * True once a foreground tool boundary completed while steers wait (without a full step
   * `usage_update`), allowing planner output to release the steer without releasing on sibling
   * tool calls in the same step.
   */
  preSteerToolBoundaryPassed: boolean;
  /** Expected initial `USER_INPUT` count for this turn (1 normally, 0 for continuation turns). */
  readonly expectedInitialUserInputs: number;
  /** Number of prompts in this turn that failed with `promptAbsent` and were resent. */
  absentPromptUserInputs: number;
  /** Post-turn-start prompts dispatched in this turn, matched against native delivery ordinals. */
  sentSteerUserInputCount: number;
  steerDeliveryWatcher: AcpPromptSteerDeliveryWatcher | undefined;
  /** True once `steerDeliveryWatcher.readDeliveredCount` returned a numeric count in this turn. */
  steerDeliveryWatcherObservedCount: boolean;
  steerDeliveryPollFiber: Fiber.Fiber<void> | undefined;
  /** Highest `promptSequence` cancelled by Send now so late cancelled/error settles don't end the turn. */
  steerNowCancelledUpToSequence: number;
  /** True while Send now is running on this turn, deduplicating concurrent clicks. */
  steerNowInFlight: boolean;
  /** True while Send now is cancelling the active prompt, suppressing cancel-time boundary updates. */
  steerNowCancelling: boolean;
  /** Pauses `followPrompt` turn settlement while Send now deletes undelivered inbox steers. */
  steerNowSettlementGate: Deferred.Deferred<void, never> | null;
  /** Resolved once every active native prompt sequence <= upToSequence has left the wire. */
  steerNowCancelDrain: {
    readonly upToSequence: number;
    readonly settled: Deferred.Deferred<void, never>;
  } | null;
  /** Latest healthy superseded prompt result retained in case a newer retrying steer exhausts -32603. */
  supersededHealthySettlement: {
    readonly sequence: number;
    readonly settle: Effect.Effect<void>;
  } | null;
  /** The images each run_code call's script attached, by tool call, taken once from the server. */
  readonly runCodeResults: Map<string, McpProviderSessions.RunCodeItemEnvelope>;
  /** Resolved terminal item status per run_code call so repeated completions preserve failures. */
  readonly runCodeStatuses: Map<string, RunCodeItemStatus>;
  /** Tool call ids whose settled run_code item status has already been reported via `onRunCodeItemSettled`. */
  readonly recordedRunCodeItemStatuses: Set<string>;
}

const PROMPT_OUTCOME_CHECK_TIMEOUT = Duration.seconds(5);
const STEER_DELIVERY_POLL_INTERVAL = Duration.millis(200);
const STEER_DELIVERY_STDIO_DRAIN_MS = 150;
const STEER_PENDING_REQUEST_RETRY_INTERVAL = Duration.millis(250);
const STEER_PENDING_REQUEST_MAX_RETRIES = 120;
/** Bounds `readPromptBackgroundActivity`; send and steer hold runtime permits while it runs. */
const PROMPT_BACKGROUND_ACTIVITY_READ_TIMEOUT = Duration.seconds(5);

type AcpRuntimeTeardownState =
  | { readonly _tag: "Idle" }
  | {
      readonly _tag: "InProgress";
      readonly completed: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError>;
    }
  | { readonly _tag: "Failed"; readonly error: ProviderAdapter.ProviderAdapterProtocolError };

function acpRootSessionUpdateIngestsOutput(
  notification: EffectAcpSchema.SessionNotification,
): boolean {
  const update = notification.update;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
      return (acpContentBlockDisplayText(update.content)?.length ?? 0) > 0;
    case "agent_message":
    case "agent_thought":
      return (update.content ?? []).some(
        (content) => (acpContentBlockDisplayText(content)?.length ?? 0) > 0,
      );
    case "tool_call":
    case "tool_call_update":
    case "plan":
    case "plan_update":
    case "plan_removed":
    case "compaction_update":
    case "compaction_summary_chunk":
      return parseSessionUpdateEvent(notification).events.some(
        (event) => event._tag === "ToolCallUpdated" || event._tag === "PlanUpdated",
      );
    default:
      return false;
  }
}

/** Monitor wakes arrive as their own chunk led by a tagged `<monitor-event task_id=…>`; bare mentions are content. */
const acpIsMonitorChatter = (text: string) =>
  /^\s*(?:<monitor-event\s|Monitor\s+["']?[0-9a-f-]{8,}["']?\s+ended)/i.test(text);

export function acpPostSettleWakeEvidence(
  notification: EffectAcpSchema.SessionNotification,
  flavor: Pick<AcpAdapterFlavor, "extractBackgroundToolMutation"> = {},
): boolean {
  if (!acpRootSessionUpdateIngestsOutput(notification)) return false;
  const update = notification.update;
  if (
    (update.sessionUpdate === "user_message_chunk" ||
      update.sessionUpdate === "agent_message_chunk") &&
    update.content.type === "text"
  ) {
    const text = update.content.text;
    if ((flavor.extractBackgroundToolMutation?.(text) ?? []).length > 0) return false;
    if (update.sessionUpdate === "agent_message_chunk" && text.trim().length === 0) return false;
    if (acpIsMonitorChatter(text)) return false;
  }
  return true;
}

/** Still-running tool updates can outlast the quiet window; they must not offer completion wakes. */
function acpPostSettleContinuationOfferEvidence(
  notification: EffectAcpSchema.SessionNotification,
  flavor: Pick<AcpAdapterFlavor, "extractBackgroundToolMutation" | "normalizeToolCall"> = {},
): boolean {
  if (!acpPostSettleWakeEvidence(notification, flavor)) {
    return false;
  }
  const update = notification.update;
  if (update.sessionUpdate === "agent_message_chunk") {
    return (acpContentBlockDisplayText(update.content)?.trim().length ?? 0) > 0;
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    return parseSessionUpdateEvent(notification).events.some((event) => {
      if (event._tag !== "ToolCallUpdated") return false;
      // Grok monitor start ACKs say completed while the task is still running.
      const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
      return toolCall.status === "completed" || toolCall.status === "failed";
    });
  }
  return false;
}

function acpPostSettleWakeShouldBuffer(
  notification: EffectAcpSchema.SessionNotification,
  backgroundWorkRunning: boolean,
): boolean {
  if (!backgroundWorkRunning) return true;
  const update = notification.update;
  return (
    update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk"
  );
}

/**
 * An app-owned wake (a delegated child finishing) is injected by the
 * orchestrator, not typed by the user. It reports on a sibling child and says
 * nothing about this session's own pending wake frames, so it must not discard
 * them the way a real user turn does.
 */
function acpIsAppOwnedWakeTurn(message: {
  readonly createdBy: string;
  readonly creationSource: string;
}): boolean {
  return message.createdBy === "agent" && message.creationSource === "server";
}

function acpIsProviderContinuationMessage(message: {
  readonly createdBy: string;
  readonly creationSource: string;
}): boolean {
  return message.createdBy === "agent" && message.creationSource === "provider";
}

function acpCarryoverTerminalShouldClearContinuation(input: {
  readonly continuationOffered: boolean;
  readonly wakeBufferLength: number;
}): boolean {
  return !input.continuationOffered && input.wakeBufferLength === 0;
}

function acpTurnStartShouldPreserveContinuation(input: {
  readonly continuationRequested: boolean;
  readonly isContinuationTurn: boolean;
  readonly wakeBufferLength: number;
}): boolean {
  return !input.isContinuationTurn && input.continuationRequested && input.wakeBufferLength > 0;
}

function acpPostSettleMonitorPromptShouldSuppress(
  mutation:
    | {
        readonly taskId: string;
        readonly status: "running" | "completed" | "failed";
      }
    | undefined,
): boolean {
  return mutation?.status === "running";
}

function acpCompletedTurnShouldTerminalizeTool(
  tool: AcpToolCallState & { readonly backgroundCommandTaskId?: string },
  flavor: Pick<AcpAdapterFlavor, "extractBackgroundTaskId" | "extractSubagentUpdate">,
): boolean {
  const status = toolStatus(tool.status);
  if (status !== "pending" && status !== "running") return false;
  // Progress output replaces the start ACK, so the registered task id outlives it.
  if (tool.backgroundCommandTaskId !== undefined) return false;
  if (flavor.extractBackgroundTaskId?.(tool) !== undefined) return false;
  return flavor.extractSubagentUpdate?.(tool) === undefined;
}

interface ActiveAcpSubagent {
  task: OrchestrationV2Subagent;
  background?: true;
  // Running wait calls on this child, by tool call id, with the run each holds.
  readonly waitCalls: Map<string, NonNullable<OrchestrationV2Subagent["awaitedByRunId"]>>;
  readonly rootSessionId: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  turnItemOrdinal: number;
  providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly parentProviderThreadId: ProviderThreadId;
  childSessionId: string | null;
  /** One swarm launch can share a task across multiple worker sessions. */
  workerIds?: ReadonlyArray<string>;
  wakeTranscript: "pending" | "retry" | undefined;
  assistantText: string;
  readonly assistantMessages: Map<string, string>;
  // Messages whose latest text waits for a delayed flush.
  readonly pendingAssistantMessages: Set<string>;
  readonly childItemOrdinals: Map<string, number>;
  nextChildOrdinal: number;
  terminalStatusProjected: boolean;
  readonly toolState: Pick<ActiveAcpTurn, "tools" | "toolUpdatesSkipped" | "toolStartedAt">;
  // ACP has no interrupted tool status; keep forced interruption across late updates.
  readonly interruptedToolIds: Set<string>;
  readonly runCodeStatuses: Map<string, RunCodeItemStatus>;
  readonly runCodeResults: Map<string, McpProviderSessions.RunCodeItemEnvelope>;
  /** Subagent tool keys whose settled run_code item status has already been reported via `onRunCodeItemSettled`. */
  readonly recordedRunCodeItemStatuses: Set<string>;
  readonly toolSessionIds: Map<string, string>;
  readonly transcriptEntryFingerprints: Map<string, string>;
  readonly transcriptStartedAt: Map<string, DateTime.Utc>;
  readonly transcriptOpenEntries: Map<string, AcpSubagentTranscriptEntry>;
  readonly lastTranscriptEntryKinds: Map<string, AcpSubagentTranscriptEntry["kind"]>;
  /** Child keys whose native transcript tail currently ends in an error entry. */
  readonly transcriptTrailingErrorChildKeys: Set<string>;
  /** Child keys whose generic (itemId-less) outliving failure was already projected since last revival. */
  readonly projectedGenericFailureChildKeys: Set<string>;
  readonly transcriptExecutionEntryIds: Set<string>;
  readonly transcriptDrainPermit: Semaphore.Semaphore;
  transcriptFollowerStop: Deferred.Deferred<void> | undefined;
  transcriptFollowerStarted: boolean;
  transcriptTrailingDrainStop: Deferred.Deferred<void> | undefined;
  transcriptTrailingDrainStarted: boolean;
  lastOutlivingFailureKey: string | null;
  lifecycleEpoch: number;
}

interface AcpNativeChildSession {
  parentSessionId: string | null;
  status: "running" | "completed" | "failed" | "cancelled";
  result: string | null;
  delegationId: string | null;
  prompt: string;
  title: string | null;
  /** Announced without a state; counts as working once it gets work or sends traffic. */
  activityUnset: boolean;
  subagent: ActiveAcpSubagent | undefined;
  owner: ActiveAcpTurn | undefined;
  readonly pending: Array<EffectAcpSchema.SessionNotification>;
}

function acpSubagentTranscriptEntryFingerprint(entry: AcpSubagentTranscriptEntry): string {
  switch (entry.kind) {
    case "reasoning":
      return JSON.stringify([entry.kind, entry.status, entry.title ?? null, entry.text]);
    case "assistant_message":
    case "user_message":
      return JSON.stringify([entry.kind, entry.text]);
    case "error":
      return JSON.stringify([entry.kind, entry.message]);
    case "tool":
      return JSON.stringify([
        entry.kind,
        entry.projectedStatus ?? null,
        entry.toolCall.status ?? null,
        entry.toolCall.kind ?? null,
        entry.toolCall.title ?? null,
        entry.toolCall.command ?? null,
        entry.toolCall.data,
      ]);
  }
}

const ACP_SUBAGENT_TRANSCRIPT_POLL_MS = [1_000, 2_000, 5_000] as const;
const ACP_PARKED_SUBAGENT_POLL_MS = 3_000;
// A subagent can report idle to its parent before its transcript records the closing reply.
const ACP_SUBAGENT_TRAILING_DRAIN_POLL_MS = [
  500, 1_000, 1_500, 2_000, 2_000, 3_000, 4_000, 5_000, 5_000, 6_000,
] as const;

function buildAcpStandardToolTurnItem(input: {
  readonly base: {
    readonly id: OrchestrationV2TurnItem["id"];
    readonly threadId: ThreadId;
    readonly runId: OrchestrationV2TurnItem["runId"];
    readonly nodeId: OrchestrationV2TurnItem["nodeId"];
    readonly providerThreadId: ProviderThreadId | null;
    readonly providerTurnId: OrchestrationV2TurnItem["providerTurnId"];
    readonly nativeItemRef: OrchestrationV2TurnItem["nativeItemRef"];
    readonly parentItemId: null;
    readonly ordinal: number;
    readonly status: ProjectedToolStatus;
    readonly title: string | null;
    readonly startedAt: DateTime.Utc;
    readonly completedAt: DateTime.Utc | null;
    readonly updatedAt: DateTime.Utc;
  };
  readonly toolCall: AcpToolCallState;
  readonly status: ProjectedToolStatus;
  readonly title: string | null;
  readonly rawInput: unknown;
  readonly rawInputRecord: Record<string, unknown> | undefined;
  readonly rawOutput: unknown;
  readonly changes: ReturnType<typeof structuredFileChanges>;
  readonly path: string | undefined;
  readonly searchedFile: boolean;
  readonly diffText: string | undefined;
  readonly monitorCommand: string | undefined;
  readonly projectAsCommandExecution: boolean;
  readonly inputVariant: string;
  // Matches the continuation offered when a command finishes after its turn.
  readonly completionWake: boolean;
}): OrchestrationV2TurnItem {
  const {
    base,
    toolCall,
    status,
    title,
    rawInput,
    rawInputRecord,
    rawOutput,
    changes,
    path,
    searchedFile,
    diffText,
    monitorCommand,
    projectAsCommandExecution,
    inputVariant,
  } = input;
  if (changes.length > 0) {
    return {
      ...base,
      type: "file_change",
      fileName: changes[0]!.path,
      changes,
      ...(diffText === undefined ? {} : { diffStr: diffText }),
    };
  }
  switch (toolCall.kind) {
    case "read": {
      const readPath = resolvedPathInfo(toolCall)?.path;
      const viewedImagePath =
        viewedImagePreviewPath(toolCall.data.imagePath) ?? viewedImagePreviewPath(path);
      return {
        ...base,
        title: path ? formatReadToolLabel(path) : (title ?? "Read file"),
        type: "dynamic_tool",
        toolName: "Read",
        ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
        input:
          readPath === undefined ||
          ["path", "filePath", "file_path"].some((key) => rawInputRecord?.[key] === readPath)
            ? (rawInputRecord ?? {})
            : { ...rawInputRecord, path: readPath },
        ...(rawOutput === undefined ? {} : { output: rawOutput }),
      };
    }
    case "search": {
      const backendSearch = acpBackendWebSearch(
        rawInputRecord,
        rawOutput,
        typeof toolCall.data.title === "string" ? toolCall.data.title : title,
      );
      if (backendSearch !== undefined) {
        const label = nonEmptyText(toolCall.data.title, title ?? "Web search")
          .replace(/:\s*$/u, "")
          // Antigravity titles the call "Running search_web".
          .replace(/^\s*(?:run(?:ning)?\s+)?(?:web_search|search_web)\s*$/iu, "Web search");
        return {
          ...base,
          title: backendSearch.query === undefined ? label : `${label}: ${backendSearch.query}`,
          type: "web_search",
          ...(backendSearch.query === undefined ? {} : { patterns: [backendSearch.query] }),
          ...(backendSearch.results.length === 0 ? {} : { results: backendSearch.results }),
        };
      }
      const pathIsQuery = resolvedPathInfo(toolCall)?.fromQuery === true;
      const searchOutput = textFromUnknown(rawOutput);
      const grepResults =
        path === undefined || searchOutput === undefined
          ? undefined
          : parseGrepOutput(searchOutput, path, { searchedFile });
      const pattern = searchToolLabelParts({ input: rawInputRecord }).query ?? path;
      return {
        ...base,
        title:
          formatSearchToolLabel({
            rawInput: rawInputRecord,
            input: rawInputRecord,
            ...(path === undefined ? {} : { pattern: path }),
          }) ?? title,
        type: "file_search",
        ...(pattern === undefined ? {} : { pattern }),
        ...(path === undefined || (pathIsQuery && searchOutput === undefined)
          ? {}
          : {
              results: grepResults
                ? [...grepResults]
                : [
                    {
                      fileName: path,
                      ...(searchOutput === undefined ? {} : { preview: searchOutput }),
                    },
                  ],
            }),
      };
    }
    case "execute": {
      const exitCode = acpProjectedCommandExitCode(status, rawOutput);
      const output = textFromUnknown(rawOutput) || textFromUnknown(toolCall.data.content);
      return {
        ...base,
        type: "command_execution",
        input: toolCall.command ?? monitorCommand ?? "",
        ...commandDescription(rawInputRecord),
        ...(output === undefined ? {} : { output }),
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(input.completionWake ? { completionWake: "always" as const } : {}),
      };
    }
    case "edit":
    case "delete":
    case "move": {
      const diffs = acpToolCallDiffs(toolCall.data.content);
      const diff = diffs.length === 1 ? diffs[0] : undefined;
      const snippet = acpToolCallSnippetEdit(diff);
      const fileName = path ?? nonEmptyText(diff?.path, toolCall.title ?? "File change");
      const singleTarget =
        diffs.length <= 1 &&
        Array.isArray(toolCall.changedPaths) &&
        toolCall.changedPaths.length === 1 &&
        toolCall.changedPaths[0]?.trim() === fileName;
      const operation = !singleTarget
        ? undefined
        : toolCall.kind === "edit"
          ? acpDiffOperation(diff, fileName)
          : toolCall.kind;
      const unpreviewable = acpToolCallDiffUnpreviewable(toolCall.data.content);
      return {
        ...base,
        type: "file_change",
        fileName,
        ...(operation === undefined ? {} : { operation }),
        ...(snippet ?? (unpreviewable || diffText === undefined ? {} : { diffStr: diffText })),
      };
    }
    case "fetch": {
      // Grok rawOutput.Content is unreadable by textFromUnknown; bounded content blocks duplicate it.
      const snippet = textFromUnknown(toolCall.data.content) ?? textFromUnknown(rawOutput);
      return {
        ...base,
        // The search label is a file-search fallback; null lets clients say "Web search".
        title: typeof toolCall.data.title === "string" ? toolCall.data.title : null,
        type: "web_search",
        ...(path === undefined ? {} : { patterns: [path] }),
        ...(path === undefined
          ? {}
          : {
              results: [
                {
                  url: path,
                  ...(snippet === undefined ? {} : { snippet }),
                },
              ],
            }),
      };
    }
    default:
      if (projectAsCommandExecution) {
        const exitCode = acpProjectedCommandExitCode(status, rawOutput);
        const output = textFromUnknown(rawOutput) || textFromUnknown(toolCall.data.content);
        return {
          ...base,
          type: "command_execution",
          input: toolCall.command ?? monitorCommand ?? "",
          ...commandDescription(rawInputRecord),
          ...(output === undefined ? {} : { output }),
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(inputVariant === "monitor" ? { monitor: true } : {}),
          ...(input.completionWake ? { completionWake: "always" as const } : {}),
        };
      }
      const viewedImagePath = viewedImagePreviewPath(toolCall.data.imagePath);
      return {
        ...base,
        type: "dynamic_tool",
        toolName: toolCall.title ?? toolCall.kind ?? null,
        ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
        input: rawInput ?? {},
        ...(rawOutput === undefined ? {} : { output: rawOutput }),
      };
  }
}

// Every expected child transcript ends in a reply, so no closing reply is still to come.
function subagentTranscriptRepliesSettled(
  subagent: ActiveAcpSubagent,
  options?: {
    readonly failedChildKeys?: ReadonlySet<string> | undefined;
    readonly cleanSiblingChildKeys?: ReadonlySet<string> | undefined;
  },
): boolean {
  const cleanSiblingKeys = options?.cleanSiblingChildKeys;
  if (cleanSiblingKeys !== undefined) {
    return [...cleanSiblingKeys].every(
      (key) => subagent.lastTranscriptEntryKinds.get(key) === "assistant_message",
    );
  }
  const failedKeys = options?.failedChildKeys;
  if (failedKeys === undefined) {
    const kinds = [...subagent.lastTranscriptEntryKinds.values()];
    return kinds.length > 0 && kinds.every((kind) => kind === "assistant_message");
  }
  const nonFailedKinds = [...subagent.lastTranscriptEntryKinds.entries()].flatMap(([key, kind]) =>
    failedKeys.has(key) ? [] : [kind],
  );
  return nonFailedKinds.every((kind) => kind === "assistant_message");
}

function outlivingFailureReportKey(report: AcpOutlivingSubagentFailureReport): string {
  const failuresKey = report.failures
    .map(
      (failure) => `${failure.itemId ?? ""}\u0001${failure.childKey ?? ""}\u0001${failure.message}`,
    )
    .join("\0");
  const cleanKey =
    report.cleanSiblingChildKeys === undefined
      ? ""
      : `\u0002${report.cleanSiblingChildKeys.join("\u0001")}`;
  return `${failuresKey}${cleanKey}`;
}

function outlivingFailureReportMessage(report: AcpOutlivingSubagentFailureReport): string {
  return report.failures.map((failure) => failure.message).join("\n\n");
}

function acpSubagentStatusIsTerminal(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled" ||
    status === "idle"
  );
}

function acpSubagentStatusBlocksTurnSettlement(status: OrchestrationV2Subagent["status"]): boolean {
  return status === "running" || status === "pending";
}

function withSubagentParked(
  task: OrchestrationV2Subagent,
  parked: boolean,
): OrchestrationV2Subagent {
  const unparked = Struct.omit(task, ["parked"]);
  return parked ? { ...unparked, parked: true } : unparked;
}

function acpSubagentRowBackground(subagent: ActiveAcpSubagent) {
  if (subagent.waitCalls.size > 0) return { background: false };
  return subagent.background ? { background: true } : {};
}

function acpSubagentHasPendingBackgroundWork(subagent: ActiveAcpSubagent): boolean {
  return (
    acpSubagentStatusBlocksTurnSettlement(subagent.task.status) || !subagent.terminalStatusProjected
  );
}

type AcpCarryoverSubagents = {
  readonly sessionId: string;
  /** The root's subscriber keeps ingesting, so late child output and terminals can still project. */
  readonly projectsLateUpdates: boolean;
  readonly subagents: ReadonlyArray<ActiveAcpSubagent>;
};

type PendingRuntimeRequest = {
  readonly generation: number;
  readonly sessionId: string;
  readonly nativeResponseAcknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
  readonly transportRequestId: string;
  readonly requestId: RuntimeRequestId;
  readonly runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
} & (
  | {
      readonly type: "approval";
      readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
    }
  | {
      readonly type: "user_input";
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers | null>;
    }
);

/** Writers update `order` and `messages` in place; readers copy them out. */
interface SnapshotMessageState {
  readonly order: Array<string>;
  readonly messages: Map<string, OrchestrationV2ConversationMessage>;
  /** Messages loaded from thought chunks; `messages` stores them as assistant text. */
  readonly reasoningIds: ReadonlySet<OrchestrationV2ConversationMessage["id"]>;
  loadingRole: "user" | "assistant" | "thought" | null;
  loadingMessageId: string | null;
  loadingIndex: number;
}

const emptySnapshotState = (): SnapshotMessageState => ({
  order: [],
  messages: new Map(),
  reasoningIds: new Set(),
  loadingRole: null,
  loadingMessageId: null,
  loadingIndex: 0,
});

/** How long a Stop waits for the agent to confirm before the user is offered Force stop. */
const ACP_STOP_CONFIRM_TIMEOUT_MS = 10_000;
const TOOL_UPDATE_PERSIST_EVERY = 10;

// Agents can resend whole calls while streaming arguments.
function shouldPersistToolUpdate(
  context: Pick<ActiveAcpTurn, "toolUpdatesSkipped">,
  key: string,
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
  reportedStatus: AcpToolCallState["status"],
): boolean {
  const skipped = context.toolUpdatesSkipped.get(key) ?? 0;
  const persist =
    reportedStatus === "completed" ||
    reportedStatus === "failed" ||
    previous === undefined ||
    previous.status !== next.status ||
    previous.title !== next.title ||
    toolCallVisibleOutputChanged(previous, next) ||
    skipped + 1 >= TOOL_UPDATE_PERSIST_EVERY;
  context.toolUpdatesSkipped.set(key, persist ? 0 : skipped + 1);
  return persist;
}

export const makeAcpAdapter = Effect.fn("makeAcpAdapter")(function* (options: AcpAdapterOptions) {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  // ripgrep leaves out the filename when it searches one file, so grep output needs to know.
  const isSearchedFile = (toolCall: AcpToolCallState, path: string | undefined, cwd?: string) => {
    if (toolCall.kind !== "search" || path === undefined) return Effect.succeed(false);
    const absolute = /^(?:[/\\]|[A-Za-z]:[/\\])/.test(path);
    if (!absolute && cwd === undefined) return Effect.succeed(false);
    return fileSystem.stat(absolute ? path : `${cwd}/${path}`).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
  };
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  // Only a flavor that answers Onicode's own requests writes grants; the server provides the store.
  const codeModeGrants = Option.getOrUndefined(
    yield* Effect.serviceOption(CodeModeGrants.CodeModeGrants),
  );
  yield* mcpSessions.recoversToolResultImages(options.instanceId);
  // agy's profile plugin server is Onicode's own too, never a user server.
  const ownMcpServerNames = (threadId: ThreadId) =>
    Effect.map(mcpSessions.read(threadId), (session) => [
      ...McpProviderSession.ownMcpServerNames(session),
      McpProviderSession.ONICODE_PLUGIN_SERVER_NAME,
    ]);
  const { flavor, selfInvocation: self } = options;
  const callLauncher = yield* writeAcpMcpCallLauncher(host.paths.stateDir);
  const readMcpContext = (threadId: ThreadId | null) =>
    threadId === null
      ? Effect.succeed(acpMcpContext(undefined, self, flavor.mcpOverHttp, callLauncher))
      : Effect.gen(function* () {
          const onicodeDelivery =
            flavor.onicodeDelivery === undefined ? "session" : yield* flavor.onicodeDelivery;
          yield* mcpSessions.captureToolResults(threadId);
          return acpMcpContext(
            yield* mcpSessions.read(threadId),
            self,
            flavor.mcpOverHttp,
            callLauncher,
            onicodeDelivery,
          );
        });
  const driver = flavor.driver;
  const continuationRequests = options.continuationRequests;
  const watchPromptOutcome = flavor.watchPromptOutcome;

  const readCapabilities = Effect.gen(function* () {
    return flavor.supportsNativeGoals === undefined
      ? flavor.capabilities
      : {
          ...flavor.capabilities,
          turns: {
            ...flavor.capabilities.turns,
            supportsNativeGoals: yield* flavor.supportsNativeGoals,
          },
        };
  });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver,
    checksVersionAtHandshake: flavor.checksVersionAtHandshake === true,
    ...(options.viewedIdlePolicy === undefined
      ? {}
      : { viewedIdlePolicy: options.viewedIdlePolicy }),
    getCapabilities: Effect.fn("AcpAdapter.getCapabilities")(function* () {
      return yield* readCapabilities;
    }),
    planSelectionTransition: Effect.fn("AcpAdapter.planSelectionTransition")(function (input) {
      return Effect.succeed(acpSelectionTransition(input));
    }),
    openSession: Effect.fn("AcpAdapter.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterOpenSessionInput) {
        const sessionScope = yield* Effect.scope;
        let itemIdentityVersion: 2 | undefined =
          input.initialProviderItemIdentityVersion ??
          (input.initialNativeThreadId === undefined ? 2 : undefined);
        const providerNativeId = (nativeId: string) =>
          acpProviderItemNativeId({
            instanceId: options.instanceId,
            itemIdentityVersion,
            nativeId,
          });
        const providerNodeId = (nativeItemId: string) =>
          idAllocator.derive.nodeFromProviderItem({
            driver,
            nativeItemId: providerNativeId(nativeItemId),
          });
        const providerMessageId = (nativeItemId: string) =>
          idAllocator.derive.messageFromProviderItem({
            driver,
            nativeItemId: providerNativeId(nativeItemId),
          });
        const providerTurnItemId = (nativeItemId: string) =>
          idAllocator.derive.turnItemFromProviderItem({
            driver,
            nativeItemId: providerNativeId(nativeItemId),
          });
        const deriveProviderTurnId = (nativeTurnId: string) =>
          idAllocator.derive.providerTurn({
            driver,
            nativeTurnId: providerNativeId(nativeTurnId),
          });
        const useProviderThreadIdentity = (thread: OrchestrationV2ProviderThread): void => {
          itemIdentityVersion = thread.nativeMetadata?.itemIdentityVersion;
        };
        const terminalEnvironmentBySessionId = new Map<string, NodeJS.ProcessEnv>();
        interface PendingTerminalEnvironment {
          readonly environment: NodeJS.ProcessEnv | undefined;
          readonly claimUnknownSession: boolean;
          readonly sessionId: string | null;
        }
        let pendingTerminalEnvironment: PendingTerminalEnvironment | null = {
          environment: (yield* readMcpContext(input.threadId)).processEnvironment,
          claimUnknownSession: input.initialNativeThreadId === undefined,
          sessionId: input.initialNativeThreadId ?? null,
        };
        const prepareTerminalEnvironment = (
          mcpContext: AcpMcpContext,
          sessionId?: string,
        ): void => {
          pendingTerminalEnvironment = {
            environment: mcpContext.processEnvironment,
            claimUnknownSession: false,
            sessionId: sessionId ?? null,
          };
        };
        const prepareClaimableTerminalEnvironment = (mcpContext: AcpMcpContext): void => {
          pendingTerminalEnvironment = {
            environment: mcpContext.processEnvironment,
            claimUnknownSession: true,
            sessionId: null,
          };
        };
        const rememberTerminalEnvironment = (
          sessionId: string,
          mcpContext: AcpMcpContext,
        ): void => {
          const environment = mcpContext.processEnvironment;
          pendingTerminalEnvironment = null;
          if (environment === undefined) {
            terminalEnvironmentBySessionId.delete(sessionId);
          } else {
            terminalEnvironmentBySessionId.set(sessionId, environment);
          }
        };
        const clientTerminals: AcpClientTerminals | undefined =
          options.clientTerminals === undefined
            ? undefined
            : yield* makeAcpClientTerminals({
                defaultCwd: input.runtimePolicy.cwd ?? process.cwd(),
                environment: options.clientTerminals.environment,
                shellCommands: options.clientTerminals.shellCommands,
                environmentForSession: (sessionId) => {
                  const remembered = terminalEnvironmentBySessionId.get(sessionId);
                  if (remembered !== undefined) return remembered;
                  if (pendingTerminalEnvironment === null) return undefined;
                  if (
                    pendingTerminalEnvironment.sessionId === null &&
                    pendingTerminalEnvironment.claimUnknownSession
                  ) {
                    pendingTerminalEnvironment = {
                      ...pendingTerminalEnvironment,
                      sessionId,
                    };
                  }
                  return pendingTerminalEnvironment.sessionId === sessionId
                    ? pendingTerminalEnvironment.environment
                    : undefined;
                },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              );
        if (clientTerminals !== undefined) {
          yield* Scope.addFinalizer(sessionScope, clientTerminals.disposeAll);
        }
        const sessionScopedId = (sessionId: string, nativeId: string): string =>
          JSON.stringify([sessionId, nativeId]);
        const embeddedTerminalsByToolCallId = new Map<
          string,
          {
            readonly sessionId: string;
            readonly terminalIds: ReadonlyArray<string>;
            readonly toolCallId: string;
          }
        >();
        const toolCallIdsByAgentTerminalId = new Map<string, Set<string>>();
        const agentTerminalsById = new Map<string, AcpAgentTerminalState>();
        const rememberEmbeddedTerminals = (input: {
          readonly sessionId: string;
          readonly toolCallId: string;
          readonly terminalIds: ReadonlyArray<string>;
        }): void => {
          const toolCallKey = sessionScopedId(input.sessionId, input.toolCallId);
          for (const terminalId of embeddedTerminalsByToolCallId.get(toolCallKey)?.terminalIds ??
            []) {
            const terminalKey = sessionScopedId(input.sessionId, terminalId);
            const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
            toolCallIds?.delete(input.toolCallId);
            if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
          }
          embeddedTerminalsByToolCallId.delete(toolCallKey);
          embeddedTerminalsByToolCallId.set(toolCallKey, {
            sessionId: input.sessionId,
            terminalIds: input.terminalIds,
            toolCallId: input.toolCallId,
          });
          for (const terminalId of input.terminalIds) {
            const terminalKey = sessionScopedId(input.sessionId, terminalId);
            const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey) ?? new Set<string>();
            toolCallIds.add(input.toolCallId);
            toolCallIdsByAgentTerminalId.set(terminalKey, toolCallIds);
          }
          for (const oldest of embeddedTerminalsByToolCallId.keys()) {
            if (embeddedTerminalsByToolCallId.size <= 256) break;
            const remembered = embeddedTerminalsByToolCallId.get(oldest);
            if (remembered === undefined) continue;
            for (const terminalId of remembered.terminalIds) {
              const terminalKey = sessionScopedId(remembered.sessionId, terminalId);
              const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
              toolCallIds?.delete(remembered.toolCallId);
              if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
            }
            embeddedTerminalsByToolCallId.delete(oldest);
          }
        };
        const embeddedTerminalCommands = (
          sessionId: string,
          toolCallId: string,
        ): ReadonlyArray<string> =>
          (
            embeddedTerminalsByToolCallId.get(sessionScopedId(sessionId, toolCallId))
              ?.terminalIds ?? []
          ).flatMap((terminalId) => {
            const command =
              clientTerminals?.readCommandLine(terminalId) ??
              agentTerminalsById.get(sessionScopedId(sessionId, terminalId))?.command;
            return command === undefined ? [] : [command];
          });
        // Client terminals run with server privileges; apply turn policy and prior user approvals.
        const clientPolicyGrants = makeAcpClientPolicyGrants();
        let latestRuntimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy = input.runtimePolicy;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const activeTurn = yield* Ref.make<ActiveAcpTurn | null>(null);
        const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
        // Agents read client capabilities once at initialize, so the setting reaches new sessions.
        const advertisePromptSuggestions = yield* promptSuggestionsEnabled;
        const lastPromptedTurn = yield* Ref.make<ActiveAcpTurn | null>(null);
        // Foreground completion releases the turn while its prompt RPC can remain open.
        // Prompts detached solely for background commands delegate retention to
        // detachedAwaitedToolIds, wakeBuffer, and continuationRequested so normal
        // completion, expiry, unawait, and session replacement never leak a wire pin.
        type PendingWirePrompt = {
          readonly turn: ActiveAcpTurn;
          detachedForCommandHold: boolean;
        };
        const pendingWirePrompts = new Set<PendingWirePrompt>();
        // Counts in-flight post-settle wake callbacks between clearing a detached command and
        // setting `continuationRequested`, so idle/pressure checks cannot evict during the handoff.
        const pendingWakeHandoffs = yield* Ref.make(0);
        const withPendingWakeHandoff = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.acquireUseRelease(
            Ref.update(pendingWakeHandoffs, (count) => count + 1),
            () => effect,
            () => Ref.update(pendingWakeHandoffs, (count) => Math.max(0, count - 1)),
          );
        // Keyed by the agent's steer id; an injection can arrive before its send returns.
        const steerInjections = new Map<string, Deferred.Deferred<void>>();
        const steerInjection = (steerId: string) => {
          const existing = steerInjections.get(steerId);
          if (existing !== undefined) return existing;
          const created = Deferred.makeUnsafe<void>();
          steerInjections.set(steerId, created);
          return created;
        };
        let pendingStopCloseTurn: ActiveAcpTurn | null = null;
        let followsAgentWorkState = false;
        let postSettleContinuationEnabled = false;
        let defersFinalizeForBackgroundWork = false;
        let agentWork: Extract<
          EffectAcpSchema.SessionUpdate,
          { sessionUpdate: "state_update" }
        > | null = null;
        // The root's last `state_update` background snapshot; null while the agent reports none.
        let agentBackgroundWork: ReadonlyArray<EffectAcpSchema.BackgroundWork> | null = null;
        // The root's last reportForegroundWork state; undefined until the agent reports one.
        let rootForegroundWork: "running" | "idle" | undefined;
        const agentRequests = new Set<object>();
        const nativeChildren = new Map<string, AcpNativeChildSession>();
        const extractSubagentUpdate = (tool: AcpToolCallState) =>
          flavor.isProvisionalSubagentTool !== undefined && !followsAgentWorkState
            ? undefined
            : flavor.extractSubagentUpdate?.(tool);
        let turnAttached = yield* Deferred.make<boolean>();
        const activeSessionId = yield* Ref.make<string | null>(null);
        // Tracks a session reopened via `session/resume` until its first non-continuation prompt.
        const resumedSessionAwaitingFirstPrompt = yield* Ref.make<string | null>(null);
        // Reported through hasPendingBackgroundWorkForThread so the run keeps ingesting their replies.
        const trailingTranscriptDrains = new Set<ActiveAcpSubagent>();
        // Outliving subagents (e.g. swarm workers) that parked at idle and may wake in a later turn.
        const idleOutlivingSubagents = new Map<string, Map<string, ActiveAcpSubagent>>();
        let reconcileOutlivingSubagents: (
          context: ActiveAcpTurn,
          options?: { readonly allowIdle?: boolean; readonly rearmOnClear?: boolean },
        ) => Effect.Effect<void> = () => Effect.void;
        const unreadToolCalls = makeAcpUnreadToolCalls();
        // session/load replays history before activeSessionId names the loaded session.
        const loadingSessionId = yield* Ref.make<string | null>(null);
        const contextUsageBySessionId = yield* Ref.make(
          new Map<string, ThreadTokenUsageSnapshot>(),
        );
        const nativeMetadataBySessionId = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThreadNativeMetadata>(),
        );
        const providerThreadByNativeSessionId = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThread>(),
        );
        const nativeBuildConfigurationBySessionId = new Map<string, AcpNativeBuildConfiguration>();
        const plansBySessionId = new Map<string, ActiveAcpTurn["plans"]>();
        const initialSessionActivationFailure = yield* Ref.make<{
          readonly sessionId: string;
          readonly error: EffectAcpErrors.AcpError;
        } | null>(null);
        const activeSessionSetup =
          yield* Ref.make<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>(null);
        const lastPublishedCatalogKey = yield* Ref.make<{
          readonly epoch: number;
          readonly key: string | null;
        }>({ epoch: 0, key: null });
        const sessionConfigurationPublishPermit = yield* Semaphore.make(1);
        const resetPublishedCatalogKey = Ref.update(lastPublishedCatalogKey, (current) => ({
          epoch: current.epoch + 1,
          key: null,
        }));
        // Per-update session config publication shares the enclosing session update/config span.
        const publishSessionConfiguration = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
        ) {
          // A grant-less run_code reads the mode the agent is in, which may differ from policy.
          const liveModeId = (yield* targetRuntime.getModeState)?.currentModeId;
          yield* mcpSessions.setLiveSessionMode(
            input.threadId,
            liveModeId === undefined ? undefined : acpChoiceId(liveModeId),
          );
          const onSessionConfigurationUpdate = flavor.onSessionConfigurationUpdate;
          if (onSessionConfigurationUpdate === undefined) return;
          yield* sessionConfigurationPublishPermit.withPermit(
            Effect.gen(function* () {
              const { epoch, key } = yield* Ref.get(lastPublishedCatalogKey);
              const configOptions = yield* targetRuntime.getConfigOptions;
              const modeState = yield* targetRuntime.getModeState;
              const setup = yield* Ref.get(activeSessionSetup);
              if (setup === null) return;
              const nextKey = yield* onSessionConfigurationUpdate(
                configOptions,
                modeState,
                setup.sessionSetupResult.models,
                {
                  lastCatalogKey: key,
                  supportsAudioInput:
                    setup.initializeResult.agentCapabilities?.promptCapabilities?.audio === true,
                },
              );
              if (nextKey === null || typeof nextKey === "string") {
                yield* Ref.update(lastPublishedCatalogKey, (current) =>
                  current.epoch === epoch ? { epoch, key: nextKey } : current,
                );
              }
            }),
          );
        });
        const isAcpV2Session = (setup: AcpSessionRuntime.AcpSessionRuntimeStartResult | null) =>
          setup !== null &&
          (setup.protocolGeneration ?? setup.initializeResult.protocolVersion) === 2;
        const setActiveSessionSetup = Effect.fnUntraced(function* (
          setup: AcpSessionRuntime.AcpSessionRuntimeStartResult,
        ) {
          followsAgentWorkState =
            flavor.followAgentWorkState === true &&
            continuationRequests !== undefined &&
            isAcpV2Session(setup);
          postSettleContinuationEnabled =
            continuationRequests !== undefined &&
            readNegotiatedFlag(flavor.enablePostSettleContinuation, setup.initializeResult);
          defersFinalizeForBackgroundWork = readNegotiatedFlag(
            flavor.deferFinalizeForBackgroundWork,
            setup.initializeResult,
          );
          agentWork = null;
          agentBackgroundWork = null;
          rootForegroundWork = undefined;
          agentRequests.clear();
          nativeChildren.clear();
          yield* Ref.set(activeSessionSetup, setup);
          yield* Ref.set(lastAppliedModel, undefined);
          yield* resetPublishedCatalogKey;
        });
        const activeSelection = yield* Ref.make<ModelSelection | null>(null);
        const lastAppliedModel = yield* Ref.make<string | undefined>(undefined);
        const readCurrentSessionModel = Effect.gen(function* () {
          const modelOption = findModelConfigOption(yield* runtime.getConfigOptions);
          const fromConfig = modelOption?.type === "select" ? modelOption.currentValue.trim() : "";
          if (fromConfig.length > 0) return fromConfig;
          const fromSetup =
            (yield* Ref.get(
              activeSessionSetup,
            ))?.sessionSetupResult.models?.currentModelId?.trim() ?? "";
          if (fromSetup.length > 0) return fromSetup;
          return yield* Ref.get(lastAppliedModel);
        });
        const activeInteractionMode = yield* Ref.make<ProviderInteractionMode | null>(null);
        // Mode values configureSession left the agent in; a later difference is the agent's own change.
        const configuredModes = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
        const readModes = Effect.gen(function* () {
          const modes = new Map<string, string>();
          let hasNativeSessionModeOption = false;
          for (const option of yield* runtime.getConfigOptions) {
            if (
              option.type === "select" &&
              (option.category === "mode" || option.category === "collaboration_mode")
            ) {
              if (option.id === ACP_SESSION_MODE_OPTION_ID) hasNativeSessionModeOption = true;
              const value = acpChoiceId(option.currentValue);
              if (value !== undefined) modes.set(option.id, value);
            }
          }
          const currentModeId = (yield* runtime.getModeState)?.currentModeId;
          const modeId = currentModeId === undefined ? undefined : acpChoiceId(currentModeId);
          if (modeId !== undefined && !hasNativeSessionModeOption) {
            modes.set(ACP_SESSION_MODE_OPTION_ID, modeId);
          }
          return modes;
        });
        const configuredRuntimeMode = yield* Ref.make<
          ProviderAdapter.ProviderAdapterRuntimePolicy["runtimeMode"] | null
        >(null);
        const promptInstructionStates = yield* Ref.make(new Map<string, OniAcpInstructionState>());
        const promptRuntimeInstructions = yield* Ref.make(new Map<string, string>());
        const deliveredAppContext = yield* Ref.make(new Map<string, ReadonlyMap<string, string>>());
        // Unique markers keep delayed prompt completions from clearing later compactions.
        const compactionMarkers = yield* Ref.make(new Map<string, symbol>());
        // ACP may patch a completed compaction again; each compaction id marks its session once.
        const completedCompactionIds = yield* Ref.make(new Set<string>());
        // Sessions compacted since their saved delivery record. Unlike compactionMarkers, runtime
        // restarts keep it, so a record the compaction outdated is never seeded again.
        const compactedSinceRecord = yield* Ref.make(new Set<string>());
        // Context use per session, for agents that report compactions only as a drop in it.
        const usageBaselines = yield* Ref.make(new Map<string, number>());
        // A reloaded session must not take the record for history a compaction removed, and the
        // server resends the user's instructions after `compactedAt`. Saved at once, so an Onicode
        // restart before the session's next turn cannot seed it again or forget the compaction.
        const dropDeliveryRecord = Effect.fnUntraced(function* (sessionId: string) {
          const recorded =
            (yield* Ref.get(nativeMetadataBySessionId)).get(sessionId) ??
            (yield* Ref.get(providerThreadByNativeSessionId)).get(sessionId)?.nativeMetadata;
          const { acpDelivered: _compacted, ...kept } = recorded ?? {};
          const rest = { ...kept, compactedAt: DateTime.formatIso(yield* DateTime.now) };
          yield* Ref.update(nativeMetadataBySessionId, (current) =>
            new Map(current).set(sessionId, rest),
          );
          const currentTurn = yield* Ref.get(activeTurn);
          if (currentTurn?.nativeThreadId === sessionId) {
            currentTurn.nativeMetadata = rest;
            yield* publishProviderThreadState(sessionId, currentTurn);
          } else {
            yield* publishProviderThreadState(sessionId, null);
          }
        });
        // The next prompt in a compacted session resends Onicode's instructions and runtime notes.
        // Only root sessions get prompts, so a marker on a child session is never read.
        const markSessionCompacted = Effect.fn("AcpAdapter.markSessionCompacted")(function* (
          sessionId: string,
          compactionId?: string,
        ) {
          if (compactionId !== undefined) {
            const key = `${sessionId}\u0000${compactionId}`;
            const alreadyMarked = yield* Ref.modify(
              completedCompactionIds,
              (current): [boolean, Set<string>] =>
                current.has(key) ? [true, current] : [false, new Set(current).add(key)],
            );
            if (alreadyMarked) return;
          }
          yield* Ref.update(compactionMarkers, (current) =>
            new Map(current).set(sessionId, Symbol()),
          );
          yield* Ref.update(compactedSinceRecord, (current) => new Set(current).add(sessionId));
          yield* Ref.update(deliveredAppContext, (current) => {
            if (!current.has(sessionId)) return current;
            const updated = new Map(current);
            updated.delete(sessionId);
            return updated;
          });
          const currentTurn = yield* Ref.get(activeTurn);
          if (currentTurn !== null && currentTurn.nativeThreadId === sessionId) {
            currentTurn.appContextOffered = undefined;
            currentTurn.appContextCommittedSequence.clear();
          }
          // Zero, not unset: the next report starts a new baseline instead of reading a saved one.
          yield* Ref.update(usageBaselines, (current) => new Map(current).set(sessionId, 0));
          yield* dropDeliveryRecord(sessionId);
        });
        const readPendingCompaction = Effect.fnUntraced(function* (sessionId: string) {
          if (flavor.readPendingCompaction === undefined) return undefined;
          return yield* flavor.readPendingCompaction(sessionId).pipe(
            Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
            Effect.orElseSucceed(() => undefined),
          );
        });
        const readUnseenPendingCompaction = Effect.fnUntraced(function* (sessionId: string) {
          const pending = yield* readPendingCompaction(sessionId);
          if (pending === undefined) return undefined;
          const key = `${sessionId}\u0000${pending.compactionId}`;
          return (yield* Ref.get(completedCompactionIds)).has(key) ? undefined : pending;
        });
        const noteContextUsage = Effect.fnUntraced(function* (sessionId: string, used: number) {
          const currentTurn = yield* Ref.get(activeTurn);
          // After an Onicode restart the usage saved with the thread is the baseline, or a
          // compaction in the session's first turn here would go unseen.
          const previous =
            (yield* Ref.get(usageBaselines)).get(sessionId) ??
            (yield* Ref.get(contextUsageBySessionId)).get(sessionId)?.usedTokens ??
            (currentTurn?.nativeThreadId === sessionId
              ? currentTurn.contextUsage?.usedTokens
              : undefined) ??
            (yield* Ref.get(providerThreadByNativeSessionId)).get(sessionId)?.contextUsage
              ?.usedTokens;
          if (previous !== undefined && used < previous * ACP_COMPACTION_USAGE_DROP) {
            const pending = yield* readUnseenPendingCompaction(sessionId);
            yield* markSessionCompacted(sessionId, pending?.compactionId);
          }
          yield* Ref.update(usageBaselines, (current) => new Map(current).set(sessionId, used));
        });
        // The history the session holds from Onicode, kept in its metadata at the end of a turn
        // that completed; none while a compaction waits for its resend.
        const withDeliveryRecord = Effect.fnUntraced(function* (
          sessionId: string,
          metadata: OrchestrationV2ProviderThreadNativeMetadata | null,
          completed: boolean,
        ) {
          const { acpDelivered: _previous, ...rest } = metadata ?? {};
          const notes = (yield* Ref.get(deliveredAppContext)).get(sessionId);
          const instructions = (yield* Ref.get(promptInstructionStates)).get(sessionId);
          const runtime = (yield* Ref.get(promptRuntimeInstructions)).get(sessionId);
          if (
            !completed ||
            (yield* Ref.get(compactionMarkers)).has(sessionId) ||
            (notes === undefined && instructions === undefined && runtime === undefined)
          ) {
            return metadata === null || _previous === undefined ? metadata : rest;
          }
          yield* Ref.update(compactedSinceRecord, (current) => {
            if (!current.has(sessionId)) return current;
            const updated = new Set(current);
            updated.delete(sessionId);
            return updated;
          });
          return {
            ...rest,
            acpDelivered: {
              sessionId,
              appContext: Object.fromEntries(
                [...(notes ?? [])].map(([key, text]) => [key, acpDeliveryDigest(text)]),
              ),
              ...(instructions === undefined
                ? {}
                : { instructions: acpInstructionStateDigest(instructions) }),
              ...(runtime === undefined ? {} : { runtime: acpDeliveryDigest(runtime) }),
            },
          };
        });
        // A session reloaded after a relaunch, an idle close or a restart keeps its history, so
        // what its record says it holds, and still matches, is not sent again.
        const seedDeliveryRecord = Effect.fnUntraced(function* (input: {
          readonly sessionId: string;
          readonly record: OrchestrationV2ProviderThreadNativeMetadata["acpDelivered"];
          readonly appContext: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
          readonly instructionState: OniAcpInstructionState;
          readonly runtimeInstructions: string;
        }) {
          const { sessionId, record } = input;
          if (
            record?.sessionId !== sessionId ||
            (yield* Ref.get(compactedSinceRecord)).has(sessionId) ||
            (yield* Ref.get(deliveredAppContext)).has(sessionId) ||
            (yield* Ref.get(promptInstructionStates)).has(sessionId) ||
            (yield* Ref.get(promptRuntimeInstructions)).has(sessionId)
          ) {
            return;
          }
          const held = (input.appContext ?? []).filter(
            (entry) => record.appContext[entry.key] === acpDeliveryDigest(entry.text),
          );
          if (held.length > 0) {
            yield* Ref.update(deliveredAppContext, (current) =>
              new Map(current).set(sessionId, mergeAcpAppContext(undefined, held)),
            );
          }
          if (record.instructions === acpInstructionStateDigest(input.instructionState)) {
            yield* Ref.update(promptInstructionStates, (current) =>
              new Map(current).set(sessionId, input.instructionState),
            );
          }
          if (record.runtime === acpDeliveryDigest(input.runtimeInstructions)) {
            yield* Ref.update(promptRuntimeInstructions, (current) =>
              new Map(current).set(sessionId, input.runtimeInstructions),
            );
          }
        });
        const advertisedCommandNames = yield* SubscriptionRef.make(
          new Map<string, ReadonlySet<string>>(),
        );
        const compactsContext =
          flavor.supportsCompaction === true ||
          flavor.compactSession !== undefined ||
          flavor.compactViaAdvertisedCommand === true;
        const runtimeRestartRequired = yield* Ref.make(false);
        const runtimeTeardownState = yield* Ref.make<AcpRuntimeTeardownState>({ _tag: "Idle" });
        const runtimeCallbackGeneration = yield* Ref.make(0);
        const sessionDeliveryGeneration = yield* Ref.make(0);
        const runtimeCallbackGenerationCounter = yield* Ref.make(0);
        const runtimeExitStatusByGeneration = new Map<
          number,
          Deferred.Deferred<EffectAcpErrors.AcpError>
        >();
        const exitStatusDeferredFor = (generation: number) => {
          let deferred = runtimeExitStatusByGeneration.get(generation);
          if (deferred === undefined) {
            deferred = Deferred.makeUnsafe<EffectAcpErrors.AcpError>();
            runtimeExitStatusByGeneration.set(generation, deferred);
            for (const oldGeneration of runtimeExitStatusByGeneration.keys()) {
              if (oldGeneration < generation - 8) {
                runtimeExitStatusByGeneration.delete(oldGeneration);
              }
            }
          }
          return deferred;
        };
        const recordRuntimeExitStatus = (
          generation: number,
          error: EffectAcpErrors.AcpError | undefined,
        ) =>
          error !== undefined && acpProcessExitFailureCode(error) !== undefined
            ? Deferred.succeed(exitStatusDeferredFor(generation), error).pipe(Effect.asVoid)
            : Effect.void;
        const allocateRuntimeCallbackGeneration = Ref.updateAndGet(
          runtimeCallbackGenerationCounter,
          (generation) => generation + 1,
        );
        const advanceRuntimeCallbackGeneration = allocateRuntimeCallbackGeneration.pipe(
          Effect.tap((generation) => Ref.set(runtimeCallbackGeneration, generation)),
        );
        const runtimeCallbackPermit = yield* Semaphore.make(1);
        const runtimeTransitionPermit = yield* Semaphore.make(1);
        const nativeResponseAcknowledgements = yield* Ref.make(
          new Map<
            string,
            {
              readonly acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
              readonly generation: number;
            }
          >(),
        );
        const pendingRuntimeRequests = yield* Ref.make(new Map<string, PendingRuntimeRequest>());
        const emitNativeResponseLifecycle =
          options.testHooks?.onNativeResponseLifecycle ?? (() => Effect.void);
        const nextElicitationOrdinal = yield* Ref.make(0);
        const snapshot = yield* Ref.make(emptySnapshotState());

        const awaitRuntimeTeardown = Effect.fnUntraced(function* () {
          const state = yield* Ref.get(runtimeTeardownState);
          if (state._tag === "InProgress") {
            yield* Deferred.await(state.completed);
          } else if (state._tag === "Failed") {
            return yield* state.error;
          }
        });
        const runRuntimeCallbackAtGeneration = <A, E, R>(
          generation: number,
          effect: Effect.Effect<A, E, R>,
        ) =>
          runtimeCallbackPermit.withPermit(
            Effect.gen(function* () {
              if ((yield* Ref.get(runtimeTeardownState))._tag !== "Idle") {
                return Option.none<A>();
              }
              if ((yield* Ref.get(runtimeCallbackGeneration)) !== generation) {
                return Option.none<A>();
              }
              return Option.some(yield* effect);
            }),
          );
        const registerNativeResponseAcknowledgement =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            generation: number,
            transportRequestId: string,
            acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>,
          ) {
            yield* Ref.update(nativeResponseAcknowledgements, (current) => {
              const updated = new Map(current);
              updated.set(transportRequestId, { acknowledgement, generation });
              return updated;
            });
            yield* emitNativeResponseLifecycle({
              type: "registered",
              generation,
              requestId: transportRequestId,
            });
            if (!(yield* Deferred.isDone(acknowledgement))) return;
            yield* Ref.update(nativeResponseAcknowledgements, (current) => {
              if (current.get(transportRequestId)?.acknowledgement !== acknowledgement) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(transportRequestId);
              return updated;
            });
          });
        const acknowledgeNativeResponse = (generation: number, transportRequestId: string) =>
          runRuntimeCallbackAtGeneration(generation, Effect.void).pipe(
            Effect.flatMap((registered) =>
              Option.isSome(registered)
                ? Effect.void
                : emitNativeResponseLifecycle({
                    type: "admission_rejected",
                    generation,
                    requestId: transportRequestId,
                  }).pipe(
                    Effect.andThen(
                      new EffectAcpErrors.AcpTransportError({
                        detail: "The ACP runtime closed before its response could be admitted",
                        cause: "Native response registration rejected during teardown",
                      }),
                    ),
                  ),
            ),
          );
        const awaitNativeResponseAcknowledgements = Effect.fnUntraced(function* (
          acknowledgements: ReadonlyArray<
            readonly [string | undefined, Deferred.Deferred<void, EffectAcpErrors.AcpError>]
          >,
        ) {
          if (acknowledgements.length === 0) return true;
          const completed = yield* Deferred.make<"settled" | "timeout">();
          yield* emitNativeResponseLifecycle({ type: "watcher_started" });
          const acknowledgementFiber = yield* Effect.forEach(
            acknowledgements,
            ([, acknowledgement]) => Deferred.await(acknowledgement).pipe(Effect.exit),
            { concurrency: "unbounded", discard: true },
          ).pipe(
            Effect.andThen(Deferred.succeed(completed, "settled")),
            Effect.interruptible,
            Effect.ensuring(emitNativeResponseLifecycle({ type: "watcher_exited" })),
            Effect.forkDetach,
          );
          yield* emitNativeResponseLifecycle({ type: "timer_started" });
          const timerFiber = yield* Effect.sleep("2 seconds").pipe(
            Effect.andThen(Deferred.succeed(completed, "timeout")),
            Effect.interruptible,
            Effect.ensuring(emitNativeResponseLifecycle({ type: "timer_exited" })),
            Effect.forkDetach,
          );
          const outcome = yield* Deferred.await(completed);
          yield* Fiber.interrupt(acknowledgementFiber);
          yield* Fiber.interrupt(timerFiber);
          if (outcome === "settled") return true;

          yield* Ref.update(nativeResponseAcknowledgements, (current) => {
            const updated = new Map(current);
            for (const [requestId, acknowledgement] of acknowledgements) {
              if (
                requestId !== undefined &&
                updated.get(requestId)?.acknowledgement === acknowledgement
              ) {
                updated.delete(requestId);
              }
            }
            return updated;
          });
          yield* Effect.forEach(
            acknowledgements,
            ([requestId]) =>
              emitNativeResponseLifecycle({
                type: "removed",
                ...(requestId === undefined ? {} : { requestId }),
              }),
            { concurrency: "unbounded", discard: true },
          );
          const timeoutError = new EffectAcpErrors.AcpTransportError({
            detail: "Timed out waiting for an admitted ACP response to reach the transport queue",
            cause: "Native response acknowledgement timed out",
          });
          yield* Effect.forEach(
            acknowledgements,
            ([requestId, acknowledgement]) =>
              Deferred.fail(acknowledgement, timeoutError).pipe(
                Effect.andThen(
                  emitNativeResponseLifecycle({
                    type: "failed",
                    ...(requestId === undefined ? {} : { requestId }),
                  }),
                ),
              ),
            { concurrency: "unbounded", discard: true },
          );
          return false;
        });
        const awaitAdmittedNativeResponses = Ref.get(nativeResponseAcknowledgements).pipe(
          Effect.flatMap((current) =>
            awaitNativeResponseAcknowledgements(
              [...current.entries()].map(
                ([requestId, entry]) => [requestId, entry.acknowledgement] as const,
              ),
            ),
          ),
        );
        const quarantineNativeTransportAtGeneration = Effect.fnUntraced(function* (
          generation: number,
        ) {
          const quarantined = yield* Ref.modify(nativeResponseAcknowledgements, (current) => {
            const updated = new Map(current);
            const acknowledgements: Array<Deferred.Deferred<void, EffectAcpErrors.AcpError>> = [];
            for (const [requestId, entry] of updated) {
              if (entry.generation !== generation) continue;
              updated.delete(requestId);
              acknowledgements.push(entry.acknowledgement);
            }
            return [acknowledgements, updated] as const;
          });
          const error = new EffectAcpErrors.AcpTransportError({
            detail: "The ACP runtime was replaced before its response reached the transport queue",
            cause: "ACP runtime transport was quarantined during teardown",
          });
          yield* Effect.forEach(
            quarantined,
            (acknowledgement) => Deferred.fail(acknowledgement, error),
            { concurrency: "unbounded", discard: true },
          );
        });
        const closeNativeTransport = runtimeCallbackPermit.withPermit(
          Effect.gen(function* () {
            yield* advanceRuntimeCallbackGeneration;
            const acknowledgements = yield* Ref.getAndSet(
              nativeResponseAcknowledgements,
              new Map(),
            );
            const error = new EffectAcpErrors.AcpTransportError({
              detail: "The ACP session closed before its admitted response reached the transport",
              cause: "ACP session transport closed",
            });
            yield* Effect.forEach(
              acknowledgements,
              ([requestId, entry]) =>
                Deferred.fail(entry.acknowledgement, error).pipe(
                  Effect.andThen(
                    emitNativeResponseLifecycle({
                      type: "removed",
                      generation: entry.generation,
                      requestId,
                    }),
                  ),
                  Effect.andThen(
                    emitNativeResponseLifecycle({
                      type: "failed",
                      generation: entry.generation,
                      requestId,
                    }),
                  ),
                ),
              { concurrency: "unbounded", discard: true },
            );
            return acknowledgements.size > 0;
          }),
        );
        const lastTurnRoute = yield* Ref.make<{
          readonly threadId: ThreadId;
          readonly providerThreadId: ProviderThreadId;
        } | null>(null);
        const wakeBuffer = yield* Ref.make<Array<EffectAcpSchema.SessionNotification>>([]);
        const noWakeReports = {
          reports: new Map<string, BackgroundWorkReport>(),
          offered: new Set<string>(),
        };
        const wakeReports = yield* Ref.make<{
          readonly reports: ReadonlyMap<string, BackgroundWorkReport>;
          readonly offered: ReadonlySet<string>;
        }>(noWakeReports);
        const recordWakeReport = Effect.fnUntraced(function* (
          key: string,
          report: BackgroundWorkReport,
        ) {
          const context = yield* Ref.get(activeTurn);
          if (context !== null && !context.promptSettled && !context.finalized) return;
          yield* Ref.update(wakeReports, ({ reports, offered }) => ({
            reports: new Map(reports).set(key, report),
            offered,
          }));
        });
        const continuationRequested = yield* Ref.make<false | "worker" | "provider">(false);
        const continuationGeneration = yield* Ref.make(0);
        const continuationPermit = yield* Semaphore.make(1);
        const continuationClosed = yield* Ref.make(false);
        // Quarantine stopped-run events so they cannot wake or attach to later runs.
        const stoppedRunQuarantine = yield* Ref.make(false);
        // Native subagents can outlive interrupts; carry lineage forward to finish their original turn items.
        const carryoverSubagents = yield* Ref.make<AcpCarryoverSubagents | null>(null);
        const handledBackgroundTaskIdsInActiveTurn = yield* Ref.make<ReadonlySet<string>>(
          new Set(),
        );
        const midTurnUnreportedCompletedTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Grok re-prompts on stale monitor notices; suppress output until a genuine terminal or app turn.
        const suppressPostSettleMonitorPrompt = yield* Ref.make(false);
        const runningBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Background command task id → the completed turn that owns its row. Ended commands stay,
        // bounded, so a later authoritative terminal still corrects the row on its run.
        const detachedBackgroundCommands = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(
          new Map(),
        );
        // Released outliving tool calls without a background task id → the completed turn that owns their row.
        const detachedUnawaitedTools = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(
          new Map(),
        );
        // Detached outliving commands that were still awaited when the turn settled post-reply,
        // mapped to their last activity timestamp so the post-settle quiet window still bounds them.
        const detachedAwaitedToolIds = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
        // Detached commands whose quiet-window hold expired, so late in-progress updates cannot
        // resurrect their row or buffer a spurious wake.
        const expiredDetachedToolIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        const isDetachableOpenPromptCommand = (tool: AcpToolCallState) =>
          toolStatus(tool.status) === "running" &&
          flavor.postSettleCommandHold?.isCommand(tool) === true;
        const hasRunningDetachedOutlivingCommands = Effect.fnUntraced(function* (
          sessionId: string | null,
        ) {
          const detached = yield* Ref.get(detachedUnawaitedTools);
          for (const [toolCallId, owner] of detached) {
            if (sessionId !== null && owner.nativeThreadId !== sessionId) continue;
            const tool = owner.tools.get(toolCallId);
            const status = tool === undefined ? undefined : toolStatus(tool.status);
            if (status === "pending" || status === "running") return true;
          }
          return false;
        });
        const hasRunningDetachedAwaitedCommands = Effect.fnUntraced(function* (
          sessionId: string | null,
        ) {
          const awaited = yield* Ref.get(detachedAwaitedToolIds);
          if (awaited.size === 0) return false;
          const active = yield* Ref.get(activeTurn);
          const detached = yield* Ref.get(detachedUnawaitedTools);
          for (const toolCallId of awaited.keys()) {
            const owner =
              detached.get(toolCallId) ??
              (active?.tools.has(toolCallId) === true ? active : undefined);
            if (owner === undefined) continue;
            if (sessionId !== null && owner.nativeThreadId !== sessionId) continue;
            const tool = owner.tools.get(toolCallId);
            const status = tool === undefined ? undefined : toolStatus(tool.status);
            if (status === "pending" || status === "running") return true;
          }
          return false;
        });
        const pendingDetachedAwaitedTasks = Effect.fnUntraced(function* (
          nativeThreadId: string,
          activeContext?: ActiveAcpTurn,
        ): Effect.fn.Return<ReadonlyArray<OrchestrationV2PendingBackgroundTask>> {
          const awaitedIds = yield* Ref.get(detachedAwaitedToolIds);
          if (awaitedIds.size === 0) return [];
          const tasks: Array<OrchestrationV2PendingBackgroundTask> = [];
          const seen = new Set<string>();
          const appendIfRunning = (toolCallId: string, tool: AcpToolCallState | undefined) => {
            if (seen.has(toolCallId) || tool === undefined) return;
            const status = toolStatus(tool.status);
            if (status !== "pending" && status !== "running") return;
            seen.add(toolCallId);
            const description = tool.command?.trim() || tool.title?.trim() || undefined;
            tasks.push({
              taskId: toolCallId,
              kind: "command",
              ...(description === undefined ? {} : { description }),
              awaited: true,
            });
          };
          if (activeContext !== undefined && activeContext.nativeThreadId === nativeThreadId) {
            for (const toolCallId of awaitedIds.keys()) {
              appendIfRunning(toolCallId, activeContext.tools.get(toolCallId));
            }
          }
          const detached = yield* Ref.get(detachedUnawaitedTools);
          for (const toolCallId of awaitedIds.keys()) {
            const owner = detached.get(toolCallId);
            if (owner === undefined || owner.nativeThreadId !== nativeThreadId) continue;
            appendIfRunning(toolCallId, owner.tools.get(toolCallId));
          }
          return tasks;
        });
        // A listed terminal is live until its `terminal_update` reports an exit status.
        const liveAgentBackgroundWork = (sessionId: string) =>
          (agentBackgroundWork ?? []).filter(
            (work) =>
              work.type !== "terminal" ||
              typeof work.terminalId !== "string" ||
              agentTerminalsById.get(sessionScopedId(sessionId, work.terminalId))?.exitStatus ===
                undefined,
          );
        const pendingAgentBackgroundTerminals = (
          sessionId: string,
        ): ReadonlyArray<OrchestrationV2PendingBackgroundTask> =>
          liveAgentBackgroundWork(sessionId).flatMap((work) => {
            if (work.type !== "terminal" || typeof work.terminalId !== "string") return [];
            const taskId = work.terminalId.trim();
            if (taskId === "") return [];
            const description =
              agentTerminalsById
                .get(sessionScopedId(sessionId, work.terminalId))
                ?.command?.trim() || undefined;
            return [
              {
                taskId,
                kind: "command" as const,
                ...(description === undefined ? {} : { description }),
              },
            ];
          });
        // Between turns the root's roster follows the agent's snapshot. The run that settled
        // the turn keeps reading while its roster lists work, so this goes to it rather than
        // session-scoped: a session-scoped write is not ordered with that run's own snapshots.
        const refreshSettledBackgroundRoster = Effect.fnUntraced(function* (sessionId: string) {
          const active = yield* Ref.get(activeTurn);
          if (active !== null && !active.finalized) return;
          if (sessionId !== (yield* Ref.get(activeSessionId))) return;
          const previous = (yield* Ref.get(providerThreadByNativeSessionId)).get(sessionId);
          if (previous === undefined) return;
          const pendingBackgroundTasks = [
            // Awaited tool calls leave the roster on their own schedule.
            ...(previous.pendingBackgroundTasks ?? []).filter((task) => task.awaited === true),
            ...pendingAgentBackgroundTerminals(sessionId),
          ];
          if (Equal.equals(previous.pendingBackgroundTasks ?? [], pendingBackgroundTasks)) return;
          const refreshed: OrchestrationV2ProviderThread = {
            ...previous,
            // The settled turn's snapshot is still cached as active; no turn runs now.
            ...(previous.status === "active" ? { status: "idle" as const } : {}),
            pendingBackgroundTasks,
            updatedAt: yield* DateTime.now,
          };
          yield* Ref.update(providerThreadByNativeSessionId, (current) =>
            new Map(current).set(sessionId, refreshed),
          );
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver,
            providerThread: refreshed,
          });
        });
        const endedDetachedBackgroundCommandLimit = 16;
        const detachedBackgroundCommandTurn = (taskId: string) =>
          Ref.get(detachedBackgroundCommands).pipe(Effect.map((turns) => turns.get(taskId)));
        /** The turn a background task's terminal belongs to: its detached turn, else the live one. */
        const backgroundCommandTurn = Effect.fnUntraced(function* (taskId: string) {
          const detached = yield* detachedBackgroundCommandTurn(taskId);
          if (detached !== undefined) return detached;
          const active = yield* Ref.get(activeTurn);
          return active?.finalized === false ? active : undefined;
        });
        const detachBackgroundCommands = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          yield* Ref.update(detachedBackgroundCommands, (current) => {
            const next = new Map(current);
            for (const taskId of context.backgroundCommands.keys()) next.set(taskId, context);
            const ended = [...next].filter(([taskId, turn]) => {
              const toolCallId = turn.toolCallIdsByBackgroundTaskId.get(taskId);
              const tool = toolCallId === undefined ? undefined : turn.tools.get(toolCallId);
              const status = tool === undefined ? "completed" : toolStatus(tool.status);
              return status !== "pending" && status !== "running";
            });
            for (const [taskId] of ended.slice(0, -endedDetachedBackgroundCommandLimit)) {
              next.delete(taskId);
            }
            return next;
          });
          if (context.unawaitedToolCallIds.size > 0) {
            yield* Ref.update(detachedUnawaitedTools, (current) => {
              const next = new Map(current);
              for (const toolCallId of context.unawaitedToolCallIds) {
                if (context.tools.has(toolCallId)) next.set(toolCallId, context);
              }
              const ended = [...next].filter(([toolCallId, turn]) => {
                const tool = turn.tools.get(toolCallId);
                const status = tool === undefined ? "completed" : toolStatus(tool.status);
                return status !== "pending" && status !== "running";
              });
              for (const [toolCallId] of ended.slice(0, -endedDetachedBackgroundCommandLimit)) {
                next.delete(toolCallId);
              }
              return next;
            });
          }
        });
        // Tombstones prevent mid-stream exit_code 0 and stale monitor events from resurrecting ended tasks.
        const endedBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        const endedBackgroundTaskIdLimit = 128;

        const setBackgroundTaskRunning =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (taskId: string, running: boolean) {
            if (running && (yield* Ref.get(endedBackgroundTaskIds)).has(taskId)) {
              return;
            }
            yield* Ref.update(runningBackgroundTaskIds, (current) => {
              if (current.has(taskId) === running) return current;
              const next = new Set(current);
              if (running) {
                next.add(taskId);
              } else {
                next.delete(taskId);
              }
              return next;
            });
          });

        const markBackgroundTaskEnded = (taskId: string) =>
          Ref.update(endedBackgroundTaskIds, (current) => {
            if (current.has(taskId)) return current;
            const next = new Set(current).add(taskId);
            for (const oldest of next) {
              if (next.size <= endedBackgroundTaskIdLimit) break;
              next.delete(oldest);
            }
            return next;
          }).pipe(Effect.andThen(setBackgroundTaskRunning(taskId, false)));

        const applyBackgroundTaskMutationRunning = (mutation: {
          readonly taskId: string;
          readonly status: "running" | "completed" | "failed";
        }) =>
          mutation.status === "running"
            ? setBackgroundTaskRunning(mutation.taskId, true)
            : markBackgroundTaskEnded(mutation.taskId);

        const trackRunningBackgroundTools =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            notification: EffectAcpSchema.SessionNotification,
          ): Effect.fn.Return<void> {
            if (flavor.extractBackgroundTaskId === undefined) return;
            for (const event of parseSessionUpdateEvent(notification).events) {
              if (event._tag !== "ToolCallUpdated") continue;
              const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
              const taskId = flavor.extractBackgroundTaskId(toolCall);
              if (taskId === undefined) continue;
              const status = toolStatus(toolCall.status);
              yield* setBackgroundTaskRunning(taskId, status === "pending" || status === "running");
            }
          });

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterEvent) =>
          Queue.offer(events, event).pipe(Effect.asVoid);
        const withModelContextWindow = Effect.fnUntraced(function* (
          sessionId: string,
          usage: ThreadTokenUsageSnapshot,
        ) {
          if (sessionId !== (yield* Ref.get(activeSessionId))) return usage;
          const selection = yield* Ref.get(activeSelection);
          const setup = yield* Ref.get(activeSessionSetup);
          if (selection === null || setup === null) return usage;
          const maxTokens = flavor.getModelContextWindow?.(selection, setup);
          return maxTokens === undefined ? usage : { ...usage, maxTokens };
        });
        const publishPendingDetachedTasks = Effect.fnUntraced(function* (
          nativeThreadId: string,
          active: ActiveAcpTurn | null,
        ) {
          const previous = (yield* Ref.get(providerThreadByNativeSessionId)).get(nativeThreadId);
          if (previous === undefined) return;
          const pendingBackgroundTasks = [
            ...(yield* pendingDetachedAwaitedTasks(nativeThreadId, active ?? undefined)),
            ...(nativeThreadId === (yield* Ref.get(activeSessionId))
              ? pendingAgentBackgroundTerminals(nativeThreadId)
              : []),
          ];
          const sessionScoped = active === null || active.terminalEmitted;
          const refreshed: OrchestrationV2ProviderThread = {
            ...previous,
            ...(sessionScoped && previous.status === "active" ? { status: "idle" as const } : {}),
            pendingBackgroundTasks,
            updatedAt: yield* DateTime.now,
          };
          yield* Ref.update(providerThreadByNativeSessionId, (current) =>
            new Map(current).set(nativeThreadId, refreshed),
          );
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver,
            providerThread: refreshed,
            ...(sessionScoped ? { sessionScoped: true } : {}),
          });
        });
        const publishProviderThreadState = Effect.fnUntraced(function* (
          sessionId: string,
          context: ActiveAcpTurn | null,
        ) {
          const knownProviderThread = (yield* Ref.get(providerThreadByNativeSessionId)).get(
            sessionId,
          );
          if (knownProviderThread === undefined) return;
          const now = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            ...knownProviderThread,
            // The settled turn's snapshot is still cached as active; no turn runs now.
            ...(context === null && knownProviderThread.status === "active"
              ? { status: "idle" as const }
              : {}),
            contextUsage:
              (yield* Ref.get(contextUsageBySessionId)).get(sessionId) ??
              knownProviderThread.contextUsage ??
              null,
            nativeMetadata:
              (yield* Ref.get(nativeMetadataBySessionId)).get(sessionId) ??
              knownProviderThread.nativeMetadata ??
              null,
            // The server orders a late report against the turn's closing snapshot by this
            // stamp, and agents can send both within the same millisecond.
            updatedAt:
              context === null
                ? DateTime.max(
                    now,
                    DateTime.add(knownProviderThread.updatedAt, { milliseconds: 1 }),
                  )
                : now,
          };
          yield* Ref.update(providerThreadByNativeSessionId, (current) =>
            new Map(current).set(sessionId, providerThread),
          );
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver,
            providerThread,
            // Agents like Kimi report usage after the prompt settles, when no run receives it.
            ...(context === null ? { sessionScoped: true } : {}),
          });
        });
        // Replayed history only records the snapshot; `ensureThread` publishes it.
        const projectExtractedContextUsage = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          live: boolean,
        ) {
          if (notification.update.sessionUpdate === "usage_update") return;
          const reportedUsage = flavor.extractContextUsage?.(notification);
          if (reportedUsage === undefined) return;
          const previous = (yield* Ref.get(contextUsageBySessionId)).get(notification.sessionId);
          const usage = yield* withModelContextWindow(notification.sessionId, {
            ...previous,
            ...reportedUsage,
          });
          if (previous !== undefined && Equal.equals(previous, usage)) return;
          yield* Ref.update(contextUsageBySessionId, (current) =>
            new Map(current).set(notification.sessionId, usage),
          );
          const context = yield* Ref.get(activeTurn);
          if (context?.nativeThreadId === notification.sessionId) context.contextUsage = usage;
          if (live) yield* publishProviderThreadState(notification.sessionId, context);
        });
        let scheduleDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void> = () =>
          Effect.void;
        let scheduleUnsettledReplyVerification: (
          context: ActiveAcpTurn,
        ) => Effect.Effect<void> = () => Effect.void;
        const cancelUnsettledReplyVerification = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
        ) {
          context.unsettledReplyVerifyGeneration += 1;
          const fiber = context.unsettledReplyVerifyFiber;
          context.unsettledReplyVerifyFiber = undefined;
          if (fiber !== undefined) {
            yield* Fiber.interrupt(fiber).pipe(Effect.forkDetach, Effect.asVoid);
          }
        });
        let refreshModelSwitchCapability: Effect.Effect<void> = Effect.void;
        let reportStartupPhase: (phase: string | undefined) => Effect.Effect<void> = () =>
          Effect.void;
        let reportRuntimeGone: Effect.Effect<void> = Effect.void;
        // Counts restart requirements, so a relaunch that started clears only its own.
        let runtimeRestartEpoch = 0;
        let relaunchRestartEpoch: number | undefined;
        // Counts agent exits, so a turn finished outside the callback permit sees one it missed.
        let runtimeExits = 0;
        const requireRuntimeRestart = Effect.gen(function* () {
          runtimeRestartEpoch += 1;
          yield* Ref.set(runtimeRestartRequired, true);
          yield* reportRuntimeGone;
        });
        // openSession configures the session itself; a late setup that lands
        // first waits here and is adopted once that configuration is in place.
        const lateSessionSetup: {
          openSessionConfigured: boolean;
          pending: Effect.Effect<void> | null;
        } = { openSessionConfigured: false, pending: null };

        const nativeLogging = options.nativeLogging?.(input.threadId);
        const promptInactivityTimeoutMillis =
          flavor.promptInactivityTimeout === undefined
            ? undefined
            : Duration.toMillis(flavor.promptInactivityTimeout);
        const unsettledReplyVerifyGraceMillis =
          flavor.unsettledReplyVerifyGrace === undefined
            ? undefined
            : Duration.toMillis(flavor.unsettledReplyVerifyGrace);
        // Each runtime owns its unanswered agent requests, so a dead process's leftovers
        // and late callbacks never reach its replacement.
        let openAgentRequests = new Set<string>();
        const notePromptProgress =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (notification?: EffectAcpSchema.SessionNotification) {
            if (
              promptInactivityTimeoutMillis === undefined &&
              flavor.postSettleCommandHold === undefined
            ) {
              return;
            }
            if (
              notification !== undefined &&
              !ACP_PROMPT_ACTIVITY_UPDATES.has(notification.update.sessionUpdate)
            ) {
              return;
            }
            const context = yield* Ref.get(activeTurn);
            if (
              context === null ||
              (notification !== undefined &&
                notification.sessionId !== context.nativeThreadId &&
                !context.subagentsBySessionId.has(notification.sessionId))
            ) {
              return;
            }
            context.lastProgressAt = yield* Clock.currentTimeMillis;
          });
        const closeAgentRequest = (agentRequests: Set<string>, requestId: string) =>
          Effect.suspend(() =>
            agentRequests.delete(requestId) && agentRequests === openAgentRequests
              ? notePromptProgress()
              : Effect.void,
          );
        const releasedToolRunning = Effect.map(Ref.get(detachedUnawaitedTools), (owners) =>
          [...owners].some(([toolCallId, owner]) => {
            const tool = owner.tools.get(toolCallId);
            const status = tool === undefined ? undefined : toolStatus(tool.status);
            return status === "pending" || status === "running";
          }),
        );
        // Released commands die with their agent; nothing else ends their rows.
        const endReleasedTools = Effect.fnUntraced(function* (
          terminalStatus: "failed" | "interrupted",
        ) {
          const active = yield* Ref.get(activeTurn);
          const owners = new Map(yield* Ref.getAndSet(detachedUnawaitedTools, new Map()));
          if (active !== null) {
            for (const toolCallId of active.unawaitedToolCallIds) owners.set(toolCallId, active);
          }
          for (const [taskId, owner] of yield* Ref.getAndSet(
            detachedBackgroundCommands,
            new Map(),
          )) {
            const toolCallId = owner.toolCallIdsByBackgroundTaskId.get(taskId);
            if (toolCallId !== undefined) owners.set(toolCallId, owner);
          }
          for (const [toolCallId, owner] of owners) {
            const tool = owner.tools.get(toolCallId);
            const status = tool === undefined ? undefined : toolStatus(tool.status);
            if (tool !== undefined && (status === "pending" || status === "running")) {
              if (terminalStatus === "interrupted") owner.stoppedToolCallIds.add(tool.toolCallId);
              yield* emitTool(owner, { ...tool, status: "failed" }, terminalStatus);
            }
          }
        });
        const lostSubagentTask = (
          subagent: ActiveAcpSubagent,
        ): OrchestrationV2PendingBackgroundTask => {
          const taskId = (subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id)).trim();
          const description = (subagent.task.title ?? subagent.task.prompt ?? "").trim();
          return {
            taskId,
            kind: "subagent",
            ...(description.length > 0 ? { description } : {}),
            providerInstanceId: subagent.task.providerInstanceId,
            childThreadId: subagent.childThreadId,
          };
        };
        // Ends the work an exited agent left behind, reporting it lost when no turn would.
        const clearTerminatedBackgroundWork = Effect.fnUntraced(function* (
          reportLost = false,
          extraLostTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [],
        ) {
          pendingWirePrompts.clear();
          agentRequests.clear();
          yield* cancelPendingRuntimeRequests();
          const { carryover, detached, runningIds, awaitedToolIds, lostAgentTerminals } =
            yield* continuationPermit.withPermit(
              Effect.gen(function* () {
                yield* Ref.update(continuationGeneration, (value) => value + 1);
                const rootSessionId = yield* Ref.get(activeSessionId);
                const lostAgentTerminals =
                  rootSessionId === null ? [] : pendingAgentBackgroundTerminals(rootSessionId);
                agentBackgroundWork = null;
                const carryover = yield* Ref.getAndSet(carryoverSubagents, null);
                if (carryover !== null) {
                  yield* Effect.forEach(carryover.subagents, stopSubagentTranscriptFollower, {
                    discard: true,
                  });
                }
                const detached = yield* Ref.getAndSet(detachedBackgroundCommands, new Map());
                const runningIds = yield* Ref.getAndSet(runningBackgroundTaskIds, new Set());
                const awaitedToolIds = yield* Ref.getAndSet(detachedAwaitedToolIds, new Map());
                yield* Ref.set(expiredDetachedToolIds, new Set());
                yield* Ref.set(wakeBuffer, []);
                yield* Ref.set(wakeReports, noWakeReports);
                yield* Ref.set(continuationRequested, false);
                yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
                yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
                yield* stopIdleOutlivingSubagents();
                yield* Ref.set(lastTurnRoute, null);
                return { carryover, detached, runningIds, awaitedToolIds, lostAgentTerminals };
              }),
            );
          const lostAwaitedCommands: Array<OrchestrationV2PendingBackgroundTask> = [];
          if (awaitedToolIds.size > 0) {
            const currentActive = yield* Ref.get(activeTurn);
            const releasedOwners = yield* Ref.get(detachedUnawaitedTools);
            const collectAwaited = (toolCallId: string, tool: AcpToolCallState | undefined) => {
              if (tool === undefined) return;
              const status = toolStatus(tool.status);
              if (status !== "pending" && status !== "running" && status !== "waiting") return;
              const description = (tool.command ?? tool.title ?? "").trim();
              lostAwaitedCommands.push({
                taskId: toolCallId.trim(),
                kind: "command",
                ...(description.length > 0 ? { description } : {}),
                ...(tool.command ? { command: tool.command } : {}),
                awaited: true,
              });
            };
            for (const toolCallId of awaitedToolIds.keys()) {
              const owner = releasedOwners.get(toolCallId);
              if (owner !== undefined) {
                collectAwaited(toolCallId, owner.tools.get(toolCallId));
              } else if (currentActive !== null) {
                collectAwaited(toolCallId, currentActive.tools.get(toolCallId));
              }
            }
          }
          yield* endReleasedTools("failed");
          const lostTasks: Array<OrchestrationV2PendingBackgroundTask> = [];
          const seenTaskIds = new Set<string>();
          const seenTools = new Set<string>();
          const addLostTask = (task: OrchestrationV2PendingBackgroundTask) => {
            if (task.taskId.length === 0 || seenTaskIds.has(task.taskId)) return;
            seenTaskIds.add(task.taskId);
            lostTasks.push(task);
          };
          if (carryover !== null) {
            for (const subagent of carryover.subagents) {
              if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
                addLostTask(lostSubagentTask(subagent));
              }
            }
            yield* terminalizeCarryoverSubagents(carryover, "failed");
          }
          for (const task of extraLostTasks) {
            addLostTask(task);
          }
          for (const [taskId, owner] of detached) {
            const toolCallId = owner.toolCallIdsByBackgroundTaskId.get(taskId);
            const tool = toolCallId === undefined ? undefined : owner.tools.get(toolCallId);
            if (tool === undefined) continue;
            const status = toolStatus(tool.status);
            if (status !== "pending" && status !== "running" && status !== "waiting") {
              continue;
            }
            const toolKey = `${owner.providerTurnId}:${tool.toolCallId}`;
            if (!seenTools.has(toolKey)) {
              seenTools.add(toolKey);
              yield* emitTool(owner, { ...tool, status: "failed" }, "failed");
            }
            const description = (tool.command ?? tool.title ?? "").trim();
            addLostTask({
              taskId: taskId.trim(),
              kind: "command",
              ...(description.length > 0 ? { description } : {}),
              ...(tool.command ? { command: tool.command } : {}),
            });
          }
          for (const task of lostAwaitedCommands) {
            addLostTask(task);
          }
          for (const task of lostAgentTerminals) {
            addLostTask(task);
          }
          for (const taskId of runningIds) {
            addLostTask({ taskId: taskId.trim(), kind: "background_task" });
          }
          if (reportLost && lostTasks.length > 0) {
            const sessionId = yield* Ref.get(activeSessionId);
            const providerThread =
              sessionId === null
                ? undefined
                : (yield* Ref.get(providerThreadByNativeSessionId)).get(sessionId);
            if (providerThread !== undefined) {
              yield* emitProviderEvent({
                type: "background_work.lost",
                driver,
                threadId: input.threadId,
                providerThreadId: providerThread.id,
                tasks: lostTasks,
              });
            }
          }
          const terminatedAt = yield* DateTime.now;
          const activeForClear = yield* Ref.get(activeTurn);
          const threadsWithPending = [...(yield* Ref.get(providerThreadByNativeSessionId))].filter(
            ([, thread]) => (thread.pendingBackgroundTasks?.length ?? 0) > 0,
          );
          for (const [nativeSessionId, thread] of threadsWithPending) {
            const sessionScoped =
              activeForClear === null ||
              activeForClear.terminalEmitted ||
              activeForClear.nativeThreadId !== nativeSessionId;
            const cleared: OrchestrationV2ProviderThread = {
              ...thread,
              ...(sessionScoped && thread.status === "active" ? { status: "idle" as const } : {}),
              pendingBackgroundTasks: [],
              updatedAt: terminatedAt,
            };
            yield* Ref.update(providerThreadByNativeSessionId, (current) =>
              new Map(current).set(nativeSessionId, cleared),
            );
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver,
              providerThread: cleared,
              ...(sessionScoped ? { sessionScoped: true } : {}),
            });
          }
        });
        const handleRuntimeTerminationAtGeneration = Effect.fn(
          "AcpAdapter.handleRuntimeTerminationAtGeneration",
        )(function* (runtimeGeneration: number, error?: EffectAcpErrors.AcpError) {
          const currentTurn = yield* Ref.get(activeTurn);
          const hasConcreteExit = error !== undefined && isAcpProcessExitedCause(error);
          const mayFinalizeTurnHere =
            currentTurn !== null &&
            !currentTurn.finalized &&
            !currentTurn.interrupted &&
            (followsAgentWorkState ||
              currentTurn.promptSettled ||
              currentTurn.outcomeResumeFiber !== undefined);
          const resolvedError =
            mayFinalizeTurnHere &&
            !hasConcreteExit &&
            (error === undefined ||
              acpMidTurnTerminationFailureCode(error) === "process_stream_ended")
              ? ((yield* Deferred.await(exitStatusDeferredFor(runtimeGeneration)).pipe(
                  Effect.timeoutOption(Duration.millis(ACP_EOF_EXIT_STATUS_WAIT_MS)),
                  Effect.provideService(Clock.Clock, wallClock),
                  Effect.map(Option.getOrUndefined),
                )) ?? error)
              : error;
          return yield* runRuntimeCallbackAtGeneration(
            runtimeGeneration,
            Effect.gen(function* () {
              const exitCode =
                resolvedError === undefined
                  ? "process_stream_ended"
                  : acpMidTurnTerminationFailureCode(resolvedError);
              const terminationFailure = makeProviderFailure({
                ...(resolvedError === undefined ? {} : { cause: resolvedError }),
                ...(exitCode === undefined ? {} : { code: exitCode }),
                ...(exitCode !== undefined ? { retryable: true } : {}),
                class: "transport_error",
              });
              runtimeExits += 1;
              yield* requireRuntimeRestart;
              if (!followsAgentWorkState) {
                // An open prompt fails with its transport. A turn held open after its prompt
                // settled, or waiting out a retry delay, has no prompt, so nothing else ends it:
                // it fails if it still waited on work or a reply, else it completes.
                const heldAtExit = yield* Ref.get(activeTurn);
                const settledAtExit =
                  heldAtExit !== null &&
                  !heldAtExit.finalized &&
                  (heldAtExit.promptSettled || heldAtExit.outcomeResumeFiber !== undefined);
                // Read before the request hold below is released.
                const failsAtExit =
                  heldAtExit !== null &&
                  settledAtExit &&
                  ((heldAtExit.promptSettledStatus === "cancelled" && !heldAtExit.interrupted) ||
                    heldAtExit.outcomeResumeFiber !== undefined ||
                    heldAtExit.replyOpen ||
                    hasDeferredBackgroundWork(heldAtExit));
                // Releasing the hold would let a sleeping deferred finalize complete the turn
                // before it is failed, so stale that timer first.
                if (heldAtExit !== null && failsAtExit) {
                  heldAtExit.backgroundFinalizeGeneration += 1;
                }
                agentRequests.clear();
                // The dead process cannot answer its pending approvals and questions.
                yield* cancelPendingRuntimeRequests();
                const held = yield* Ref.get(activeTurn);
                const heldStill = held !== null && held === heldAtExit && !held.finalized;
                if (heldStill && settledAtExit && !failsAtExit) {
                  yield* finalizeTurn(held, held.promptSettledStatus ?? "completed");
                }
                // Between turns, settle lingering work.
                const exitedBetweenTurns = held === null || held.finalized;
                const activeHeld = heldStill && failsAtExit;
                if (activeHeld) {
                  yield* cancelOutcomeResume(held);
                  for (const tool of held.tools.values()) {
                    const status = toolStatus(tool.status);
                    if (status === "pending" || status === "running" || status === "waiting") {
                      yield* emitTool(held, { ...tool, status: "failed" }, "failed");
                    }
                  }
                  yield* terminalizeOpenSubagents(held, "failed");
                  const heldPromptDropped = yield* isInitialPromptDropped(held);
                  yield* finalizeTurn(
                    held,
                    "failed",
                    terminationFailure,
                    heldPromptDropped ? { promptDropped: true } : undefined,
                  );
                }
                yield* clearTerminatedBackgroundWork(exitedBetweenTurns);
                return;
              }
              agentWork = { sessionUpdate: "state_update", state: "idle", stopReason: "error" };
              for (const child of nativeChildren.values()) {
                if (child.status !== "running") continue;
                child.status = "failed";
                child.result = null;
              }
              const context = yield* Ref.get(activeTurn);
              const lostNativeChildren: Array<OrchestrationV2PendingBackgroundTask> = [];
              for (const child of nativeChildren.values()) {
                if (
                  child.subagent === undefined ||
                  acpSubagentStatusIsTerminal(child.subagent.task.status)
                )
                  continue;
                if (acpSubagentStatusBlocksTurnSettlement(child.subagent.task.status)) {
                  lostNativeChildren.push(lostSubagentTask(child.subagent));
                }
                child.result = null;
                yield* publishNativeChildStatus(child, "failed");
              }
              yield* clearTerminatedBackgroundWork(
                context === null || context.finalized,
                lostNativeChildren,
              );
              if (context !== null) {
                if (!context.finalized && !context.interrupted) {
                  yield* terminalizeOpenForegroundTools(context, "failed");
                  yield* terminalizeOpenSubagents(context, "failed");
                }
                const activePromptDropped = yield* isInitialPromptDropped(context);
                yield* finalizeTurn(
                  context,
                  "failed",
                  terminationFailure,
                  activePromptDropped ? { promptDropped: true } : undefined,
                );
              }
            }),
          );
        }, Effect.asVoid);
        // A tool-call notification that was dropped may have named a path, so the calls it
        // could describe are recorded before the next message is read.
        const noteUndecodableNotification = Effect.fn("AcpAdapter.noteUndecodableNotification")(
          function* (method: string, payload: unknown) {
            const unread = unreadToolCallUpdate(method, payload);
            if (unread === undefined) return;
            const fromRootSession =
              unread.sessionId === undefined ||
              unread.sessionId === (yield* Ref.get(activeSessionId));
            unreadToolCalls.add(
              unread,
              fromRootSession ? ((yield* Ref.get(activeTurn))?.tools.keys() ?? []) : [],
            );
          },
        );
        const makeRuntimeInput = (
          runtimeGeneration: number,
          agentRequests: Set<string>,
          agentTracking: AcpAgentTracking,
          mcpContext: AcpMcpContext,
          resumeSessionId?: string,
          onTermination: AcpAdapterRuntimeInput["onTermination"] = (error) =>
            handleRuntimeTerminationAtGeneration(runtimeGeneration, error),
        ): AcpAdapterRuntimeInput => {
          return {
            threadId: input.threadId,
            cwd: input.runtimePolicy.cwd ?? process.cwd(),
            runtimePolicy: input.runtimePolicy,
            ...(input.runtimePolicy.workspace === undefined
              ? {}
              : { extraRoots: input.runtimePolicy.workspace.extraRoots }),
            mcpServers: mcpContext.servers,
            acpMcpServers: mcpContext.acpServers,
            httpMcpServers: mcpContext.httpServers,
            ...(mcpContext.processEnvironment === undefined
              ? {}
              : { processEnvironment: mcpContext.processEnvironment }),
            ...(mcpContext.mcpProviderSessionId === undefined
              ? {}
              : { mcpProviderSessionId: mcpContext.mcpProviderSessionId }),
            ...(mcpContext.mcpCapabilities === undefined
              ? {}
              : { mcpCapabilities: mcpContext.mcpCapabilities }),
            onicodeDelivery: mcpContext.onicodeDelivery,
            ...(resumeSessionId === undefined
              ? {}
              : {
                  resumeSessionId,
                  // A runtime spawned for a session loads it during start, after initialize.
                  onSessionResume: Effect.suspend(() => reportStartupPhase("resume")),
                }),
            interruptPromptOnCancel: flavor.interruptPromptOnCancel ?? false,
            clientCapabilities: {
              fs: {
                readTextFile: flavor.clientFileSystem !== undefined,
                writeTextFile: flavor.clientFileSystem?.writeTextFile !== undefined,
              },
              terminal: clientTerminals !== undefined,
              elicitation: { form: {}, ...(flavor.onUrlElicitation ? { url: {} } : {}) },
              ...(advertisePromptSuggestions ? { session: { promptSuggestions: {} } } : {}),
              ...(flavor.clientCapabilitiesMeta ? { _meta: flavor.clientCapabilitiesMeta } : {}),
            },
            clientInfo: { name: "onicode", version: "0.0.0" },
            onTermination: (error) =>
              Effect.sync(() => {
                agentRequests.clear();
                endAcpAgentTracking(agentTracking);
              }).pipe(
                Effect.andThen(recordRuntimeExitStatus(runtimeGeneration, error)),
                Effect.andThen(onTermination(error)),
              ),
            ...(promptInactivityTimeoutMillis === undefined
              ? {}
              : {
                  onIncomingRequest: (requestId: string) =>
                    Effect.sync(() => {
                      agentRequests.add(requestId);
                    }),
                }),
            onUndecodableNotification: noteUndecodableNotification,
            onOutgoingResponseFailure: (requestId, error) =>
              Ref.modify(nativeResponseAcknowledgements, (current) => {
                const entry = current.get(requestId);
                if (entry === undefined || entry.generation !== runtimeGeneration) {
                  return [
                    emitNativeResponseLifecycle({
                      type: "late_noop",
                      generation: runtimeGeneration,
                      requestId,
                    }),
                    current,
                  ] as const;
                }
                const updated = new Map(current);
                updated.delete(requestId);
                return [
                  Deferred.fail(entry.acknowledgement, error).pipe(
                    Effect.andThen(
                      emitNativeResponseLifecycle({
                        type: "removed",
                        generation: runtimeGeneration,
                        requestId,
                      }),
                    ),
                    Effect.asVoid,
                  ),
                  updated,
                ] as const;
              }).pipe(Effect.flatten, Effect.andThen(closeAgentRequest(agentRequests, requestId))),
            onOutgoingResponse: (requestId) =>
              Ref.modify(nativeResponseAcknowledgements, (current) => {
                const entry = current.get(requestId);
                if (entry === undefined || entry.generation !== runtimeGeneration) {
                  return [
                    emitNativeResponseLifecycle({
                      type: "late_noop",
                      generation: runtimeGeneration,
                      requestId,
                    }),
                    current,
                  ] as const;
                }
                const updated = new Map(current);
                updated.delete(requestId);
                return [
                  Deferred.succeed(entry.acknowledgement, undefined).pipe(
                    Effect.andThen(
                      emitNativeResponseLifecycle({
                        type: "removed",
                        generation: runtimeGeneration,
                        requestId,
                      }),
                    ),
                    Effect.asVoid,
                  ),
                  updated,
                ] as const;
              }).pipe(Effect.flatten, Effect.andThen(closeAgentRequest(agentRequests, requestId))),
            ...(nativeLogging?.requestLogger === undefined
              ? {}
              : { requestLogger: nativeLogging.requestLogger }),
            protocolLogging: nativeLogging?.protocolLogging ?? {
              logIncoming: false,
              logOutgoing: false,
              logger: () => Effect.void,
            },
          };
        };
        let runtimeScope: Scope.Closeable | undefined;
        let runtimeStartedAt = 0;
        const activeReplacementScopes = new Set<Scope.Closeable>();
        const closeActiveReplacementScopes = Effect.suspend(() => {
          const scopes = [...activeReplacementScopes];
          activeReplacementScopes.clear();
          return Effect.forEach(
            scopes,
            (scope) => Scope.close(scope, Exit.void).pipe(Effect.ignore),
            { discard: true },
          );
        });
        let runtime!: AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeMcpBridge: AcpMcpOverAcpBridge | undefined;
        // The process environment carries this thread's identity and MCP access.
        let runtimeThreadId: ThreadId | null = null;
        yield* Effect.addFinalizer(() =>
          closeActiveReplacementScopes.pipe(
            Effect.andThen(
              runtimeScope === undefined
                ? Effect.void
                : Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore),
            ),
          ),
        );
        const sessionClosedError = () =>
          new EffectAcpErrors.AcpTransportError({
            detail: "The ACP session closed before its replacement runtime started",
            cause: "ACP session transport closed",
          });
        const retireCurrentRuntime = Effect.gen(function* () {
          yield* runtimeCallbackPermit.withPermit(
            Effect.gen(function* () {
              yield* quarantineNativeTransportAtGeneration(
                yield* Ref.get(runtimeCallbackGeneration),
              );
              yield* advanceRuntimeCallbackGeneration;
            }),
          );
          if (!(yield* Ref.get(continuationClosed))) {
            yield* requireRuntimeRestart;
          }
          if (runtimeScope !== undefined) {
            yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
          }
        });
        // Only an answered refusal leaves the agent in a known state; otherwise retire it so the
        // next use starts a fresh one instead of waiting on the stuck process again.
        const retireUnlessAnswered = <A, E, R>(
          effect: Effect.Effect<A, E, R>,
          shouldKeep?: () => boolean,
        ) =>
          effect.pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) ||
              shouldKeep?.() === true ||
              exit.cause.reasons.some(
                (reason) =>
                  Cause.isFailReason(reason) && Predicate.isTagged(reason.error, "AcpRequestError"),
              )
                ? Effect.void
                : retireCurrentRuntime,
            ),
          );

        const resolveItemOrdinal = (context: ActiveAcpTurn, nativeItemId: string) =>
          Effect.sync(() => {
            const existing = context.itemOrdinals.get(nativeItemId);
            if (existing !== undefined) return existing;
            const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
            context.itemOrdinals.set(nativeItemId, ordinal);
            return ordinal;
          });

        const resolveSubagentChildOrdinal = (subagent: ActiveAcpSubagent, nativeItemId: string) => {
          const existing = subagent.childItemOrdinals.get(nativeItemId);
          if (existing !== undefined) return existing;
          const ordinal = subagent.nextChildOrdinal++;
          subagent.childItemOrdinals.set(nativeItemId, ordinal);
          return ordinal;
        };

        // Each retry episode after a recovery gets its own row, placed after the turn's progress so far.
        const failureItemKey = (context: ActiveAcpTurn): string => {
          const key = `terminal-failure:${context.providerTurnId}`;
          return context.recoveredProviderRetries === undefined
            ? key
            : `${key}:${context.recoveredProviderRetries}`;
        };

        const failureItemId = (context: ActiveAcpTurn): TurnItemId | undefined =>
          context.recoveredProviderRetries === undefined
            ? undefined
            : idAllocator.derive.turnItemFromProviderItem({
                driver,
                nativeItemId: failureItemKey(context),
              });

        const emitProviderRetry = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "running" | "completed" | "interrupted" | "cancelled",
        ) {
          const state = context.providerRetry;
          if (state === undefined) return;
          if (status === "completed") {
            context.recoveredProviderRetries = (context.recoveredProviderRetries ?? 0) + 1;
          }
          if (status !== "running") context.providerRetry = undefined;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: makeProviderRetryTurnItem({
              ...(state.id === undefined ? {} : { id: state.id }),
              driver,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              failure: state.failure,
              retry: state.retry,
              startedAt: state.startedAt,
              itemOrdinal: state.itemOrdinal,
              status,
              updatedAt: yield* DateTime.now,
            }),
          });
        });

        const reportProviderRetry = Effect.fnUntraced(function* (notice: {
          readonly sessionId: string;
          readonly failure: OrchestrationV2ProviderFailure;
          readonly attempt?: number;
          readonly maxAttempts?: number | null;
          readonly retryDelayMs?: number | null;
        }) {
          const context = yield* Ref.get(activeTurn);
          if (
            context === null ||
            context.finalized ||
            context.interrupted ||
            context.nativeThreadId !== notice.sessionId ||
            (yield* Ref.get(stoppedRunQuarantine))
          )
            return;
          const previous = context.providerRetry;
          context.providerRetry = {
            id: previous === undefined ? failureItemId(context) : previous.id,
            failure: notice.failure,
            retry: {
              attempt: notice.attempt ?? (previous?.retry.attempt ?? 0) + 1,
              maxAttempts: notice.maxAttempts ?? null,
              retryDelayMs: notice.retryDelayMs ?? null,
            },
            startedAt: previous?.startedAt ?? (yield* DateTime.now),
            itemOrdinal:
              previous?.itemOrdinal ??
              (yield* resolveItemOrdinal(context, failureItemKey(context))),
          };
          yield* emitProviderRetry(context, "running");
        });

        const lastCapturedProposedPlan = yield* Ref.make<{
          readonly nativeTurnId: string;
          readonly markdown: string;
          readonly planId: OrchestrationV2PlanArtifact["id"];
        } | null>(null);
        const captureProposedPlan = Effect.fnUntraced(function* (input: {
          readonly planMarkdown: string;
        }) {
          const context = yield* Ref.get(activeTurn);
          if (context === null) return;
          const markdown = input.planMarkdown.trim();
          if (markdown.length === 0) return;
          const previous = yield* Ref.get(lastCapturedProposedPlan);
          if (
            previous !== null &&
            previous.nativeTurnId === context.nativeTurnId &&
            previous.markdown === markdown
          ) {
            return;
          }
          const nativeItemId = `${context.nativeTurnId}:proposed-plan`;
          const planId =
            previous !== null && previous.nativeTurnId === context.nativeTurnId
              ? previous.planId
              : yield* idAllocator.allocate
                  .plan({
                    threadId: context.input.threadId,
                    runId: context.input.runId,
                    driver,
                  })
                  .pipe(Effect.orDie);
          yield* Ref.set(lastCapturedProposedPlan, {
            nativeTurnId: context.nativeTurnId,
            markdown,
            planId,
          });
          const now = yield* DateTime.now;
          const nodeId = idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId });
          const ordinal = yield* resolveItemOrdinal(context, nativeItemId);
          const nativeItemRef = { driver, nativeId: nativeItemId, strength: "weak" as const };
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: nodeId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              parentNodeId: context.input.rootNodeId,
              rootNodeId: context.input.rootNodeId,
              kind: "plan",
              status: "completed",
              countsForRun: false,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: context.startedAt,
              completedAt: now,
            },
          });
          yield* emitProviderEvent({
            type: "plan.updated",
            driver,
            plan: {
              id: planId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId,
              kind: "proposed_plan",
              status: "completed",
              markdown,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: turnItemId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              startedAt: context.startedAt,
              completedAt: now,
              updatedAt: now,
              type: "proposed_plan",
              planId,
              markdown,
              streaming: false,
            },
          });
        });
        const lastProposedPlanMarkdown = Effect.gen(function* () {
          const context = yield* Ref.get(activeTurn);
          const previous = yield* Ref.get(lastCapturedProposedPlan);
          return context !== null && previous?.nativeTurnId === context.nativeTurnId
            ? previous.markdown
            : undefined;
        });

        const rememberSnapshotMessage = (message: OrchestrationV2ConversationMessage) =>
          Ref.update(snapshot, (current) => {
            const key = String(message.id);
            if (!current.messages.has(key)) current.order.push(key);
            current.messages.set(key, message);
            return current;
          });

        const textStreamFor = (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
        ): ActiveTextStream =>
          kind === "user"
            ? context.user
            : kind === "assistant"
              ? context.assistant
              : context.reasoning;

        const textEmissionPermit = yield* Semaphore.make(1);
        /**
         * Emits the stream's current segment. A `flushOf` call is a delayed
         * flush: it emits only while that segment is still current and has
         * unsent text. The permit keeps a flush from landing after the
         * segment's completed snapshot.
         */
        const emitTextSegment = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          completed: boolean,
          flushOf?: ActiveTextSegment,
          closedStatus: "completed" | "interrupted" = "completed",
        ) {
          const segment = textStreamFor(context, kind).current;
          if (segment === null) return;
          if (flushOf !== undefined && (segment !== flushOf || !segment.dirty)) return;
          yield* writeTextSegment(context, kind, segment, completed, closedStatus);
        }, textEmissionPermit.withPermit);

        const writeTextSegment = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          segment: ActiveTextSegment,
          completed: boolean,
          closedStatus: "completed" | "interrupted" = "completed",
        ) {
          // The node carries no text, so it changes only when the segment
          // opens and when it completes.
          const emitsNode = completed || !segment.emitted;
          segment.emitted = true;
          segment.dirty = false;
          // Read the text in the same step that clears `dirty`. Chunks keep
          // appending while this emission yields; each one marks the segment
          // dirty again and reaches the next flush or the close.
          const text = segment.text;
          // Re-emitting a closed segment, as when it becomes the answer, keeps when it closed.
          const now = segment.completedAt ?? (yield* DateTime.now);
          if (completed) segment.completedAt = now;
          const ordinal = yield* resolveItemOrdinal(context, segment.nativeItemId);
          const nodeId = providerNodeId(segment.nativeItemId);
          const turnItemId = providerTurnItemId(segment.nativeItemId);
          const nativeItemRef = {
            driver,
            nativeId: segment.nativeItemId,
            strength: "weak" as const,
          };
          const itemStatus = completed ? closedStatus : "running";
          if (kind !== "user" && emitsNode) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver,
              node: {
                id: nodeId,
                threadId: context.input.threadId,
                runId: context.input.runId,
                parentNodeId: context.input.rootNodeId,
                rootNodeId: context.input.rootNodeId,
                kind: kind === "assistant" ? "assistant_message" : "reasoning",
                status: itemStatus,
                countsForRun: false,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
              },
            });
          }
          if (kind !== "reasoning") {
            const messageId = providerMessageId(segment.nativeItemId);
            const messageNodeId = kind === "user" ? context.input.rootNodeId : nodeId;
            const message: OrchestrationV2ConversationMessage = {
              createdBy: kind === "user" ? "user" : "agent",
              creationSource: "provider",
              id: messageId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: messageNodeId,
              role: kind,
              text,
              attachments: [],
              streaming: !completed,
              createdAt: segment.startedAt,
              updatedAt: now,
            };
            yield* emitProviderEvent({ type: "message.updated", driver, message });
            yield* emitProviderEvent(
              kind === "user"
                ? {
                    type: "turn_item.updated",
                    driver,
                    turnItem: {
                      createdBy: "user",
                      creationSource: "provider",
                      id: turnItemId,
                      threadId: context.input.threadId,
                      runId: context.input.runId,
                      nodeId: messageNodeId,
                      providerThreadId: context.input.providerThread.id,
                      providerTurnId: context.providerTurnId,
                      nativeItemRef,
                      parentItemId: null,
                      ordinal,
                      status: completed ? "completed" : "running",
                      title: null,
                      startedAt: segment.startedAt,
                      completedAt: completed ? now : null,
                      updatedAt: now,
                      type: "user_message",
                      messageId,
                      inputIntent: "turn_start",
                      text,
                      attachments: [],
                    },
                  }
                : {
                    type: "turn_item.updated",
                    driver,
                    turnItem: {
                      id: turnItemId,
                      threadId: context.input.threadId,
                      runId: context.input.runId,
                      nodeId,
                      providerThreadId: context.input.providerThread.id,
                      providerTurnId: context.providerTurnId,
                      nativeItemRef,
                      parentItemId: null,
                      ordinal,
                      status: itemStatus,
                      title: null,
                      startedAt: segment.startedAt,
                      completedAt: completed ? now : null,
                      updatedAt: now,
                      type: "assistant_message",
                      ...(segment.finalAnswer === true ? { phase: "final_answer" as const } : {}),
                      messageId,
                      text,
                      streaming: !completed,
                    },
                  },
            );
            if (completed) yield* rememberSnapshotMessage(message);
            return;
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: turnItemId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status: itemStatus,
              title: null,
              startedAt: segment.startedAt,
              completedAt: completed ? now : null,
              updatedAt: now,
              type: "reasoning",
              text,
              streaming: !completed,
            },
          });
        });

        /**
         * Publishes a text change. A segment's first text emits at once so
         * live output starts immediately; later changes coalesce into one
         * snapshot per ACP_TEXT_FLUSH_INTERVAL. Closing the segment emits its
         * final text and makes a pending flush a no-op.
         */
        const publishTextSegment = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
        ) {
          const segment = textStreamFor(context, kind).current;
          if (segment === null) return;
          if (!segment.emitted) return yield* emitTextSegment(context, kind, false);
          if (segment.dirty) return;
          segment.dirty = true;
          yield* emitTextSegment(context, kind, false, segment).pipe(
            Effect.delay(ACP_TEXT_FLUSH_INTERVAL),
            Effect.forkIn(sessionScope),
          );
        });

        const closeTextStream = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          closedStatus: "completed" | "interrupted" = "completed",
        ) {
          const stream = textStreamFor(context, kind);
          const segment = stream.current;
          if (segment === null) return;
          yield* emitTextSegment(context, kind, true, undefined, closedStatus);
          if (segment.sourceMessageId !== null) {
            stream.closedNamedSegments.set(segment.sourceMessageId, segment);
          }
          if (kind === "assistant") {
            const closing = context.closingAssistantSegments;
            const reopened = closing.findIndex(
              (closed) => closed.nativeItemId === segment.nativeItemId,
            );
            if (reopened !== -1) closing.splice(reopened, 1);
            segment.interrupted = closedStatus === "interrupted";
            closing.push(segment);
          }
          stream.current = null;
        });

        const markAssistantSegmentFinal = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          segment: ActiveTextSegment,
        ) {
          if (segment.finalAnswer === true) return;
          segment.finalAnswer = true;
          yield* textEmissionPermit.withPermit(
            writeTextSegment(context, "assistant", segment, true),
          );
        });

        const lastAssistantReply = (context: ActiveAcpTurn): ActiveTextSegment | null =>
          context.assistant.current ??
          context.closingAssistantSegments.findLast((segment) => segment.interrupted !== true) ??
          null;

        const closeTextStreams = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          closedStatus: "completed" | "interrupted" = "completed",
        ) {
          yield* closeTextStream(context, "user");
          yield* closeTextStream(context, "reasoning", closedStatus);
          yield* closeTextStream(context, "assistant", closedStatus);
        });

        const finalizePreSteerReply = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          segment: ActiveTextSegment,
        ) {
          const hasText = segment.text.trim().length > 0;
          if (hasText && context.assistant.current === segment) {
            segment.finalAnswer = true;
          }
          yield* closeTextStreams(context);
          if (hasText) {
            yield* markAssistantSegmentFinal(context, segment);
          }
        });

        const emitSteerStatus = (
          context: ActiveAcpTurn,
          messageId: MessageId,
          status: "pending" | "completed" | "cancelled",
          atPromptStart = false,
        ) =>
          emitProviderEvent({
            type: "steer.updated",
            driver,
            threadId: context.input.threadId,
            runId: context.input.runId,
            messageId,
            status,
            ...(atPromptStart ? { atPromptStart: true } : {}),
          });

        const emitPendingSteer = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          steer: PendingPromptSteer,
        ) {
          if (steer.pendingEmitted) return;
          steer.pendingEmitted = true;
          yield* emitSteerStatus(context, steer.messageId, "pending");
        });

        const isForegroundToolState = (context: ActiveAcpTurn, tool: AcpToolCallState): boolean => {
          if (
            context.subagents.has(tool.toolCallId) ||
            context.unawaitedToolCallIds.has(tool.toolCallId)
          ) {
            return false;
          }
          for (const [taskId, mappedToolCallId] of context.toolCallIdsByBackgroundTaskId) {
            if (
              mappedToolCallId === tool.toolCallId &&
              (context.backgroundCommands.has(taskId) ||
                context.persistentBackgroundTaskIds.has(taskId))
            ) {
              return false;
            }
          }
          if (flavor.isPersistentBackgroundTool?.(tool) === true) {
            return false;
          }
          if (
            flavor.toolOutlivesPrompt?.(tool) === true &&
            flavor.postSettleCommandHold?.isCommand(tool) !== true
          ) {
            return false;
          }
          return true;
        };

        const hasOpenForegroundTools = (
          context: ActiveAcpTurn,
          ignoreToolCallId?: string,
        ): boolean => {
          for (const tool of context.tools.values()) {
            if (tool.toolCallId === ignoreToolCallId) continue;
            const status = toolStatus(tool.status);
            if (status !== "pending" && status !== "running") continue;
            if (!isForegroundToolState(context, tool)) continue;
            return true;
          }
          return false;
        };

        const isSteerDeliveryPaused = (context: ActiveAcpTurn): boolean =>
          context.steerNowCancelling || context.steerNowSettlementGate !== null;

        const hasOpenPreSteerAssistantText = (context: ActiveAcpTurn): boolean => {
          const current = context.assistant.current;
          return (
            current !== null &&
            current.text.trim().length > 0 &&
            context.completedPreSteerStep?.reply !== current
          );
        };

        const releasePromptSteers = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          ready: ReadonlyArray<PendingPromptSteer>,
          atPromptStart: boolean,
        ) {
          if (ready.length === 0) return;
          const releasedSet = new Set(ready);
          const remaining = context.pendingPromptSteers.filter((steer) => !releasedSet.has(steer));
          context.pendingPromptSteers.splice(0, context.pendingPromptSteers.length, ...remaining);
          if (atPromptStart) {
            const preSteerStep = context.completedPreSteerStep;
            context.completedPreSteerStep = null;
            context.preSteerToolBoundaryPassed = false;
            if (preSteerStep !== null && preSteerStep.reply !== null) {
              yield* finalizePreSteerReply(context, preSteerStep.reply);
              // Only mark `answeringSteer` when a pre-steer reply existed; mid-tool steers can
              // precede interim narration before follow-up tools and must not promote it to final.
              context.steerBoundary?.onSteerReleased?.();
            } else {
              yield* closeTextStreams(context);
            }
          }
          for (const steer of ready) {
            yield* emitPendingSteer(context, steer);
            steer.released = true;
            yield* steer.recordAppContextDelivery;
            yield* emitSteerStatus(context, steer.messageId, "completed", atPromptStart);
          }
        });

        const syncSteerDelivery = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          options?: {
            readonly incomingPostSteerUpdate?: boolean;
            readonly forSettlement?: boolean;
          },
        ): Effect.fn.Return<number | undefined> {
          if (
            (!options?.forSettlement && context.finalized) ||
            context.pendingPromptSteers.length === 0 ||
            context.steerDeliveryWatcher === undefined
          ) {
            return undefined;
          }
          const deliveredCount = yield* context.steerDeliveryWatcher.readDeliveredCount;
          if (deliveredCount !== undefined) {
            context.steerDeliveryWatcherObservedCount = true;
          }
          const confirmedByReceipt = new Set<PendingPromptSteer>();
          const inspectNativeMessageState = context.steerDeliveryWatcher.inspectNativeMessageState;
          if (inspectNativeMessageState !== undefined) {
            const uncertainByNativeId = new Map<string, Array<PendingPromptSteer>>();
            for (const steer of context.pendingPromptSteers) {
              if (
                steer.deleteAttemptedUncertain &&
                steer.uncertainDeleteNativeMessageId !== null &&
                steer.expectedUserInputOrdinal > 0
              ) {
                const group = uncertainByNativeId.get(steer.uncertainDeleteNativeMessageId);
                if (group === undefined) {
                  uncertainByNativeId.set(steer.uncertainDeleteNativeMessageId, [steer]);
                } else {
                  group.push(steer);
                }
              }
            }
            for (const [nativeMessageId, group] of uncertainByNativeId) {
              const nativeState = yield* inspectNativeMessageState(nativeMessageId);
              if (nativeState === "delivered") {
                for (const steer of group) {
                  steer.deleteAttemptedUncertain = false;
                  steer.uncertainDeleteNativeMessageId = null;
                  confirmedByReceipt.add(steer);
                }
              } else if (nativeState === "deleted") {
                const removedOrdinals = group.map((steer) => steer.expectedUserInputOrdinal);
                const groupSet = new Set(group);
                for (const steer of group) {
                  steer.expectedUserInputOrdinal = 0;
                  steer.uncertainDeleteNativeMessageId = null;
                }
                compactRemovedSteerOrdinals(context, removedOrdinals, groupSet);
              }
            }
          }
          if (deliveredCount === undefined && confirmedByReceipt.size === 0) {
            return undefined;
          }
          let firstUncertainOrdinal = Number.POSITIVE_INFINITY;
          for (const steer of context.pendingPromptSteers) {
            if (
              steer.deleteAttemptedUncertain &&
              steer.expectedUserInputOrdinal > 0 &&
              steer.expectedUserInputOrdinal < firstUncertainOrdinal
            ) {
              firstUncertainOrdinal = steer.expectedUserInputOrdinal;
            }
          }
          const nowMs = yield* Clock.currentTimeMillis;
          const confirmed: Array<PendingPromptSteer> = [];
          for (const steer of context.pendingPromptSteers) {
            const inFlight =
              steer.attemptDispatched !== null && (yield* Deferred.isDone(steer.attemptDispatched));
            if (!inFlight) continue;
            if (!confirmedByReceipt.has(steer)) {
              if (deliveredCount === undefined || steer.expectedUserInputOrdinal <= 0) {
                continue;
              }
              // An uncertain native delete can shift all ordinals at or after it down by 1 if the
              // delete took effect on disk; only confirm them once every dispatched steer is accounted for.
              const requiredDeliveredCount =
                steer.expectedUserInputOrdinal >= firstUncertainOrdinal
                  ? Math.max(steer.expectedUserInputOrdinal, context.sentSteerUserInputCount)
                  : steer.expectedUserInputOrdinal;
              if (deliveredCount < requiredDeliveredCount) {
                continue;
              }
            }
            if (!steer.deliveryConfirmed) {
              steer.deliveryConfirmed = true;
              steer.deliveryConfirmedAt = nowMs;
            }
            confirmed.push(steer);
          }
          if (confirmed.length === 0) return deliveredCount;
          if (options?.forSettlement === true) {
            yield* releasePromptSteers(context, confirmed, false);
            return deliveredCount;
          }
          // Native files can land a few ms ahead of the closing stdio update; wait briefly while a
          // pre-steer reply or foreground tool is still open on stdout so timeline order stays exact.
          if (
            options?.incomingPostSteerUpdate !== true &&
            (hasOpenPreSteerAssistantText(context) || hasOpenForegroundTools(context)) &&
            confirmed.every(
              (steer) =>
                nowMs - (steer.deliveryConfirmedAt ?? nowMs) < STEER_DELIVERY_STDIO_DRAIN_MS,
            )
          ) {
            return deliveredCount;
          }
          yield* releasePromptSteers(context, confirmed, true);
          return deliveredCount;
        });

        const stopSteerDeliveryPoll = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          const poll = context.steerDeliveryPollFiber;
          context.steerDeliveryPollFiber = undefined;
          if (poll !== undefined) {
            yield* Fiber.interrupt(poll).pipe(Effect.forkDetach, Effect.asVoid);
          }
        });

        const ensureSteerDeliveryPoll = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          generation: number,
        ) {
          if (
            context.finalized ||
            context.pendingPromptSteers.length === 0 ||
            context.steerDeliveryWatcher === undefined ||
            context.steerDeliveryPollFiber !== undefined
          ) {
            return;
          }
          const loop = Effect.gen(function* () {
            for (;;) {
              yield* Effect.sleep(STEER_DELIVERY_POLL_INTERVAL);
              const keepGoing = yield* runRuntimeCallbackAtGeneration(
                generation,
                Effect.gen(function* () {
                  if (context.finalized || context.pendingPromptSteers.length === 0) {
                    if (context.steerDeliveryPollFiber === fiber) {
                      context.steerDeliveryPollFiber = undefined;
                    }
                    return false;
                  }
                  if (!isSteerDeliveryPaused(context)) {
                    yield* syncSteerDelivery(context);
                  }
                  const shouldContinue =
                    !context.finalized && context.pendingPromptSteers.length > 0;
                  if (!shouldContinue && context.steerDeliveryPollFiber === fiber) {
                    context.steerDeliveryPollFiber = undefined;
                  }
                  return shouldContinue;
                }),
              );
              if (!Option.contains(keepGoing, true)) return;
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (context.steerDeliveryPollFiber === fiber) {
                  context.steerDeliveryPollFiber = undefined;
                }
              }),
            ),
            Effect.asVoid,
          );
          const fiber: Fiber.Fiber<void> = yield* loop.pipe(Effect.forkIn(sessionScope));
          context.steerDeliveryPollFiber = fiber;
        });

        const settlePendingPromptSteers = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          settledStatus: "completed" | "interrupted" | "failed" | "cancelled",
        ) {
          yield* stopSteerDeliveryPoll(context);
          const verifiedDeliveredCount =
            context.pendingPromptSteers.length > 0 && context.steerDeliveryWatcher !== undefined
              ? yield* syncSteerDelivery(context, { forSettlement: true })
              : undefined;
          context.completedPreSteerStep = null;
          context.preSteerToolBoundaryPassed = false;
          for (const steer of context.pendingPromptSteers.splice(0)) {
            const everDispatched = yield* Deferred.isDone(steer.dispatched);
            const inFlight =
              steer.attemptDispatched !== null && (yield* Deferred.isDone(steer.attemptDispatched));
            const allowUnverifiedCompletedFallback =
              verifiedDeliveredCount === undefined &&
              !context.steerDeliveryWatcherObservedCount &&
              !steer.deleteAttemptedUncertain;
            if (
              settledStatus === "completed" &&
              inFlight &&
              (allowUnverifiedCompletedFallback || steer.deliveryConfirmed)
            ) {
              yield* steer.recordAppContextDelivery;
              if (steer.pendingEmitted || steer.deliveryConfirmed) {
                steer.released = true;
                yield* emitSteerStatus(context, steer.messageId, "completed");
              }
              continue;
            }
            // Interrupted, failed, cancelled, or unconfirmed: roll back offered app context and
            // leave pending so orchestration reports delivery unconfirmed or requeues the steer.
            steer.rollbackAppContext();
            if (everDispatched) yield* emitPendingSteer(context, steer);
          }
        });

        const releaseDeferredPromptSteers = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          if (context.steerDeliveryWatcherObservedCount) return;
          if (context.completedPreSteerStep === null && !context.preSteerToolBoundaryPassed) return;
          const ready: Array<PendingPromptSteer> = [];
          for (const steer of context.pendingPromptSteers) {
            if (steer.deleteAttemptedUncertain) continue;
            const inFlight =
              steer.attemptDispatched !== null && (yield* Deferred.isDone(steer.attemptDispatched));
            if (inFlight) ready.push(steer);
          }
          if (ready.length === 0) return;
          yield* releasePromptSteers(context, ready, true);
        });

        const applySteerBoundaryUpdate = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ) {
          const boundary = context.steerBoundary;
          if (boundary === undefined || context.finalized || isSteerDeliveryPaused(context)) return;
          const update = notification.update;
          const isKnownToolCall =
            (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
            context.tools.has(update.toolCallId);
          const completingToolCallId =
            update.sessionUpdate === "tool_call_update" &&
            (update.status === "completed" || update.status === "failed")
              ? update.toolCallId
              : undefined;
          const updatedTool =
            completingToolCallId === undefined
              ? undefined
              : context.tools.get(completingToolCallId);
          const isForegroundToolUpdate =
            updatedTool === undefined ? true : isForegroundToolState(context, updatedTool);
          const hasPendingSteers = context.pendingPromptSteers.length > 0;
          const needsOpenForegroundTools =
            hasPendingSteers &&
            (completingToolCallId !== undefined ||
              (context.preSteerToolBoundaryPassed &&
                context.completedPreSteerStep === null &&
                (update.sessionUpdate === "agent_thought_chunk" ||
                  update.sessionUpdate === "agent_message_chunk" ||
                  update.sessionUpdate === "agent_thought" ||
                  update.sessionUpdate === "agent_message")));
          const action = boundary.onSessionUpdate({
            notification,
            ingestsOutput: acpRootSessionUpdateIngestsOutput(notification),
            hasPendingSteers,
            hasCompletedPreSteerReply: context.completedPreSteerStep !== null,
            hasCompletedPreSteerBoundary: context.preSteerToolBoundaryPassed,
            hasOpenForegroundTools: needsOpenForegroundTools
              ? hasOpenForegroundTools(context, completingToolCallId)
              : false,
            isForegroundToolUpdate,
            isKnownToolCall,
          });
          if (action === "mark_reply_complete") {
            const reply = lastAssistantReply(context);
            context.completedPreSteerStep = {
              reply: reply !== null && reply.text.trim().length > 0 ? reply : null,
            };
            context.preSteerToolBoundaryPassed = true;
            if (update.sessionUpdate === "usage_update") {
              yield* syncSteerDelivery(context);
            }
            return;
          }
          if (action === "mark_tool_boundary") {
            context.preSteerToolBoundaryPassed = true;
            return;
          }
          if (action === "finalize_reply") {
            const reply = lastAssistantReply(context);
            if (reply !== null && reply.text.trim().length > 0) {
              yield* finalizePreSteerReply(context, reply);
            }
            return;
          }
          if (context.pendingPromptSteers.length === 0) return;
          const startsFreshOutput =
            (update.sessionUpdate === "tool_call" && !isKnownToolCall) ||
            ((update.sessionUpdate === "agent_thought_chunk" ||
              update.sessionUpdate === "agent_thought") &&
              context.reasoning.current === null) ||
            ((update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_message") &&
              context.assistant.current === null);
          if (action === "release_deferred" || startsFreshOutput) {
            const deliveredCount = yield* syncSteerDelivery(context, {
              incomingPostSteerUpdate: true,
            });
            if (deliveredCount !== undefined) {
              // Watcher is authoritative: if a new tool call opened before delivery, prior text was
              // pre-tool narration rather than a completed pre-steer final answer.
              if (
                update.sessionUpdate === "tool_call" &&
                !isKnownToolCall &&
                context.pendingPromptSteers.length > 0
              ) {
                context.completedPreSteerStep = null;
                context.preSteerToolBoundaryPassed = false;
              }
              return;
            }
            if (action === "release_deferred") {
              yield* releaseDeferredPromptSteers(context);
            }
          }
        });

        const applySteerBoundaryPermissionRequest = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          request: EffectAcpSchema.RequestPermissionRequest,
        ) {
          const boundary = context.steerBoundary;
          if (boundary?.onPermissionRequest === undefined) return;
          if (
            context.finalized ||
            isSteerDeliveryPaused(context) ||
            request.sessionId !== context.nativeThreadId
          )
            return;
          const isKnownToolCall = context.tools.has(request.toolCall.toolCallId);
          const action = boundary.onPermissionRequest({
            request,
            hasPendingSteers: context.pendingPromptSteers.length > 0,
            hasCompletedPreSteerReply: context.completedPreSteerStep !== null,
            hasCompletedPreSteerBoundary: context.preSteerToolBoundaryPassed,
            isKnownToolCall,
          });
          if (context.pendingPromptSteers.length === 0) return;
          if (action === "release_deferred" || action === "sync_delivery") {
            const deliveredCount = yield* syncSteerDelivery(context, {
              incomingPostSteerUpdate: true,
            });
            if (deliveredCount !== undefined) {
              // Watcher is authoritative: if a new root permission request arrived before delivery,
              // prior text was pre-interaction narration rather than a completed pre-steer answer.
              if (!isKnownToolCall && context.pendingPromptSteers.length > 0) {
                context.completedPreSteerStep = null;
                context.preSteerToolBoundaryPassed = false;
              }
              return;
            }
            if (action === "release_deferred") {
              yield* releaseDeferredPromptSteers(context);
            }
          }
        });

        const applySteerBoundaryUserInputRequest = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          sessionId?: string,
        ) {
          const boundary = context.steerBoundary;
          if (
            boundary?.onUserInputRequest === undefined ||
            context.finalized ||
            isSteerDeliveryPaused(context) ||
            (sessionId !== undefined && sessionId !== context.nativeThreadId)
          )
            return;
          const action = boundary.onUserInputRequest({
            hasPendingSteers: context.pendingPromptSteers.length > 0,
            hasCompletedPreSteerReply: context.completedPreSteerStep !== null,
            hasCompletedPreSteerBoundary: context.preSteerToolBoundaryPassed,
          });
          if (context.pendingPromptSteers.length === 0) return;
          const deliveredCount = yield* syncSteerDelivery(context, {
            incomingPostSteerUpdate: true,
          });
          if (deliveredCount !== undefined) {
            if (context.pendingPromptSteers.length > 0) {
              context.completedPreSteerStep = null;
              context.preSteerToolBoundaryPassed = false;
            }
            return;
          }
          if (action === "release_deferred") {
            yield* releaseDeferredPromptSteers(context);
          }
        });

        // A reply the agent continues past without a tool call (e.g. after a Stop hook) is
        // still an answer, except short pre-reasoning narration superseded by a full final reply.
        const markClosingAssistantSegments = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          const lastTextLength =
            context.closingAssistantSegments
              .findLast((segment) => segment.interrupted !== true && segment.text.trim().length > 0)
              ?.text.trim().length ?? 0;
          for (const segment of context.closingAssistantSegments.slice(0, -1)) {
            // A reply a steer cut off stays interrupted, not an answer.
            if (segment.finalAnswer === true || segment.interrupted === true) continue;
            const trimmed = segment.text.trim();
            if (trimmed.length === 0) continue;
            if (
              trimmed.length < 180 &&
              lastTextLength > trimmed.length * 2 &&
              looksLikeInterimNarration(trimmed)
            ) {
              continue;
            }
            yield* markAssistantSegmentFinal(context, segment);
          }
        });

        const closeTextStreamsForNewTool = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          for (const kind of ["assistant", "reasoning"] as const) {
            const segment = textStreamFor(context, kind).current;
            if (
              segment !== null &&
              (segment.sourceMessageId !== null || !acpUnnamedTextEndsInsideCode(segment.text))
            ) {
              yield* closeTextStream(context, kind);
            }
          }
          yield* closeTextStream(context, "user");
          context.closingAssistantSegments.length = 0;
        });

        const openTextSegment = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          sourceMessageId: string | null,
        ) {
          const stream = textStreamFor(context, kind);
          const closed =
            sourceMessageId === null ? undefined : stream.closedNamedSegments.get(sourceMessageId);
          // A new object, so a flush scheduled before the close stays a no-op.
          const segment: ActiveTextSegment =
            closed === undefined
              ? {
                  nativeItemId:
                    sourceMessageId === null
                      ? `${context.nativeTurnId}:${kind}:${stream.nextSegment}`
                      : `${context.nativeTurnId}:${kind}:message:${sourceMessageId}`,
                  startedAt: yield* DateTime.now,
                  sourceMessageId,
                  text: "",
                  emitted: false,
                  dirty: false,
                  completedAt: null,
                }
              : { ...closed, emitted: false, dirty: false, completedAt: null };
          if (closed === undefined) stream.nextSegment += 1;
          stream.current = segment;
          return segment;
        });

        const appendText = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          text: string,
          messageId?: string | null,
        ) {
          if (text.length === 0) return;
          for (const other of ["user", "reasoning", "assistant"] as const) {
            if (other !== kind) yield* closeTextStream(context, other);
          }
          const stream = textStreamFor(context, kind);
          const sourceMessageId = messageId || null;
          if (
            stream.current !== null &&
            sourceMessageId !== null &&
            stream.current.sourceMessageId !== null &&
            stream.current.sourceMessageId !== sourceMessageId
          ) {
            yield* closeTextStream(context, kind);
          }
          let segment = stream.current;
          if (segment === null) {
            segment = yield* openTextSegment(context, kind, sourceMessageId);
          } else if (segment.sourceMessageId === null && sourceMessageId !== null) {
            // Agents may omit the first messageId; retain projected identity until the first later id.
            segment.sourceMessageId = sourceMessageId;
          }
          segment.text += text;
          yield* publishTextSegment(context, kind);
        });

        const replaceText = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          text: string,
          messageId: string,
        ) {
          for (const other of ["user", "reasoning", "assistant"] as const) {
            if (other !== kind) yield* closeTextStream(context, other);
          }
          let segment = textStreamFor(context, kind).current;
          if (segment?.sourceMessageId !== messageId) {
            yield* closeTextStream(context, kind);
            segment = yield* openTextSegment(context, kind, messageId);
          }
          segment.text = text;
          yield* publishTextSegment(context, kind);
        });

        const emitSubagentAssistant = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          text: string,
          mode: "append" | "replace" = "append",
          messageId?: string | null,
        ) {
          if (text.length === 0 && mode === "append") return;
          const nativeItemId = `${subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id}:message:${messageId ?? "result"}`;
          const previous = subagent.assistantMessages.get(nativeItemId);
          const messageText = mode === "replace" ? text : `${previous ?? ""}${text}`;
          subagent.assistantMessages.set(nativeItemId, messageText);
          subagent.assistantText = messageText;
          if (mode === "append" && previous !== undefined) {
            if (subagent.pendingAssistantMessages.has(nativeItemId)) return;
            subagent.pendingAssistantMessages.add(nativeItemId);
            yield* writeSubagentAssistant(subagent, nativeItemId, true).pipe(
              Effect.delay(ACP_SUBAGENT_TEXT_FLUSH_INTERVAL),
              Effect.forkIn(sessionScope),
            );
            return;
          }
          subagent.pendingAssistantMessages.delete(nativeItemId);
          yield* writeSubagentAssistant(subagent, nativeItemId, false);
        });

        // Reads the pending set under the permit, so it also waits for a write in progress.
        const flushPendingSubagentAssistant = (subagent: ActiveAcpSubagent) =>
          Effect.suspend(() =>
            Effect.forEach(
              [...subagent.pendingAssistantMessages],
              (nativeItemId) => writeSubagentAssistantUnlocked(subagent, nativeItemId, true),
              { discard: true },
            ),
          );

        const flushSubagentAssistant = (subagent: ActiveAcpSubagent) =>
          textEmissionPermit.withPermit(flushPendingSubagentAssistant(subagent));

        const writeSubagentAssistant = (
          subagent: ActiveAcpSubagent,
          nativeItemId: string,
          onlyIfPending: boolean,
        ) =>
          textEmissionPermit.withPermit(
            writeSubagentAssistantUnlocked(subagent, nativeItemId, onlyIfPending),
          );

        const writeSubagentAssistantUnlocked = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          nativeItemId: string,
          onlyIfPending: boolean,
        ) {
          if (onlyIfPending && !subagent.pendingAssistantMessages.delete(nativeItemId)) return;
          const text = subagent.assistantMessages.get(nativeItemId);
          if (text === undefined) return;
          const now = yield* DateTime.now;
          const ordinal = resolveSubagentChildOrdinal(subagent, nativeItemId);
          const artifacts = makeSubagentConversationArtifacts({
            messageId: providerMessageId(nativeItemId),
            turnItemId: providerTurnItemId(nativeItemId),
            threadId: subagent.childThreadId,
            rootNodeId: subagent.childRootNodeId,
            providerThreadId: subagent.task.providerThreadId,
            providerTurnId: null,
            nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
            role: "assistant",
            text,
            ordinal,
            now,
          });
          yield* emitProviderEvent({ type: "message.updated", driver, message: artifacts.message });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: artifacts.turnItem,
          });
        });

        const projectSubagentNotification = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          notification: EffectAcpSchema.SessionNotification,
          owner?: ActiveAcpTurn,
        ) {
          const update = notification.update;
          if (update.sessionUpdate === "agent_message_chunk") {
            const text = acpContentBlockDisplayText(update.content);
            if (text !== undefined) {
              yield* emitSubagentAssistant(subagent, text, "append", update.messageId);
            }
          } else if (update.sessionUpdate === "tool_call_content_chunk") {
            yield* projectSubagentTool(subagent, notification.sessionId, update, undefined, owner);
          } else if (update.sessionUpdate === "agent_message") {
            if (update.content === undefined) return;
            const text = (update.content ?? [])
              .flatMap((content) => {
                const display = acpContentBlockDisplayText(content);
                return display === undefined ? [] : [display];
              })
              .join("\n");
            yield* emitSubagentAssistant(subagent, text, "replace", update.messageId);
          }
        });

        const projectSubagentTool = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          sessionId: string,
          toolCall:
            | AcpToolCallState
            | Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "tool_call_content_chunk" }>,
          projectedStatus?: ProjectedToolStatus,
          owner?: ActiveAcpTurn,
        ) {
          const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
          const key =
            sessionId === subagent.childSessionId
              ? `${nativeTaskId}:tool:${toolCall.toolCallId}`
              : `${nativeTaskId}:session:${sessionId}:tool:${toolCall.toolCallId}`;
          const context = subagent.toolState;
          const rootSessionId = yield* Ref.get(activeSessionId);
          subagent.toolSessionIds.set(key, sessionId);
          const previous = context.tools.get(key);
          if ("sessionUpdate" in toolCall) {
            if (toolCall.content.type !== "content") return;
            const text = acpContentBlockDisplayText(toolCall.content.content);
            if (text === undefined || text.length === 0) return;
            toolCall = {
              toolCallId: toolCall.toolCallId,
              data: { content: appendToolContentText(previous?.data.content, text) },
            };
          }
          const merged = mergeToolCallState(previous, toolCall);
          const effectiveProjectedStatus =
            projectedStatus ?? (owner === undefined ? undefined : stoppedToolStatus(owner, merged));
          const wasInterrupted = subagent.interruptedToolIds.has(key);
          if (merged.status !== "failed") subagent.interruptedToolIds.delete(key);
          if (effectiveProjectedStatus === "interrupted") subagent.interruptedToolIds.add(key);
          const explicitStoppedStatus: "interrupted" | undefined =
            effectiveProjectedStatus === "interrupted" ||
            (merged.status === "failed" && subagent.interruptedToolIds.has(key))
              ? "interrupted"
              : undefined;
          context.tools.set(key, merged);
          if (
            effectiveProjectedStatus === undefined &&
            explicitStoppedStatus === undefined &&
            !shouldPersistToolUpdate(context, key, previous, merged, merged.status)
          )
            return;
          const mcpIdentity = extractMcpToolCallIdentity(merged, {
            embeddedTerminalCommands: [
              ...embeddedTerminalCommands(sessionId, toolCall.toolCallId),
              ...(rootSessionId === null
                ? []
                : embeddedTerminalCommands(rootSessionId, toolCall.toolCallId)),
            ],
          });
          const now = yield* DateTime.now;
          const rawOutput = merged.data.rawOutput ?? merged.data.content;
          const rawInputRecord = unknownRecord(merged.data.rawInput);
          const mcpToolName =
            mcpIdentity === undefined ? undefined : `${mcpIdentity.server}.${mcpIdentity.tool}`;
          const isRunCode =
            mcpToolName !== undefined && resolveOniMcpToolId(mcpToolName) === RUN_CODE_TOOL_NAME;
          const mcpOutput =
            mcpIdentity !== undefined && rawOutput !== undefined
              ? acpMcpToolCallOutput(rawOutput)
              : undefined;
          const resolvedRunCode =
            isRunCode && mcpOutput !== undefined
              ? yield* resolveSubagentRunCodeResult(subagent, key, mcpOutput)
              : undefined;
          const effectiveOutput =
            resolvedRunCode?.output ?? (isRunCode ? mcpOutput : undefined) ?? rawOutput;
          const rawToolStatus = toolStatus(merged.status);
          const baseStatus: ProjectedToolStatus = effectiveProjectedStatus ?? rawToolStatus;
          let runCodeStatus: RunCodeItemStatus | undefined;
          if (isRunCode && (baseStatus === "completed" || baseStatus === "failed")) {
            runCodeStatus = runCodeItemStatus(effectiveOutput) ?? subagent.runCodeStatuses.get(key);
            if (runCodeStatus !== undefined) {
              subagent.runCodeStatuses.set(key, runCodeStatus);
            }
          }
          const runCodeStopped =
            runCodeStatus === "failed" &&
            (wasInterrupted ||
              (owner !== undefined &&
                owner.interrupted &&
                flavor.isCancelledToolCall === undefined));
          if (runCodeStopped) subagent.interruptedToolIds.add(key);
          const status = resolveProjectedRunCodeToolStatus({
            baseStatus,
            explicitStoppedStatus,
            runCodeStopped,
            runCodeStatus,
          });
          const startedAt = context.toolStartedAt.get(key) ?? now;
          context.toolStartedAt.set(key, startedAt);
          const ordinal = resolveSubagentChildOrdinal(subagent, key);
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: providerTurnItemId(key),
              threadId: subagent.childThreadId,
              runId: null,
              nodeId: subagent.childRootNodeId,
              providerThreadId: subagent.task.providerThreadId,
              providerTurnId: null,
              nativeItemRef: { driver, nativeId: key, strength: "strong" },
              parentItemId: null,
              ordinal,
              status,
              title: merged.title ?? merged.kind ?? "Tool",
              startedAt,
              completedAt: completedAtForStatus(status, now),
              updatedAt: now,
              type: "dynamic_tool",
              ...(mcpIdentity === undefined
                ? {}
                : mcpToolPresentation({
                    serverName: mcpIdentity.server,
                    toolName: mcpIdentity.tool,
                    source: unknownRecord(
                      (
                        unknownRecord(unknownRecord(merged.data.rawOutput)?.result) ??
                        unknownRecord(merged.data.rawOutput)
                      )?._meta,
                    )?.source,
                    ownServers: yield* ownMcpServerNames(subagent.task.threadId),
                  })),
              toolName:
                mcpToolName === undefined ? (merged.title ?? merged.kind ?? "Tool") : mcpToolName,
              input:
                mcpIdentity === undefined
                  ? (merged.data.rawInput ?? null)
                  : (mcpIdentity.input ??
                    unknownRecord(rawInputRecord?.arguments) ??
                    rawInputRecord ??
                    {}),
              output: effectiveOutput ?? null,
            },
          });
          if (
            isRunCode &&
            (status === "completed" || status === "failed" || status === "interrupted") &&
            !subagent.recordedRunCodeItemStatuses.has(key)
          ) {
            subagent.recordedRunCodeItemStatuses.add(key);
            if (flavor.onRunCodeItemSettled !== undefined) {
              yield* flavor.onRunCodeItemSettled(status);
            }
          }
        });

        const terminalizeSubagentTools = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
          for (const [key, tool] of subagent.toolState.tools) {
            if (
              toolStatus(tool.status) !== "running" &&
              toolStatus(tool.status) !== "pending" &&
              toolStatus(tool.status) !== "waiting"
            )
              continue;
            const sessionId = subagent.toolSessionIds.get(key);
            if (sessionId !== undefined)
              yield* projectSubagentTool(
                subagent,
                sessionId,
                { ...tool, status: "failed" },
                "interrupted",
              );
          }
        });

        const projectSubagentTranscriptEntry = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          entry: AcpSubagentTranscriptEntry,
        ) {
          const fingerprint = acpSubagentTranscriptEntryFingerprint(entry);
          if (subagent.transcriptEntryFingerprints.get(entry.itemId) === fingerprint) {
            return false;
          }
          subagent.transcriptEntryFingerprints.set(entry.itemId, fingerprint);
          const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
          const nativeItemId = `${subagent.rootSessionId}:${nativeTaskId}:transcript:${entry.itemId}`;
          const now = yield* DateTime.now;
          const startedAt =
            subagent.transcriptStartedAt.get(entry.itemId) ?? entry.createdAt ?? now;
          subagent.transcriptStartedAt.set(entry.itemId, startedAt);
          const ordinal = resolveSubagentChildOrdinal(subagent, nativeItemId);
          const nativeItemRef = {
            driver,
            nativeId: nativeItemId,
            strength: "strong" as const,
          };

          switch (entry.kind) {
            case "reasoning": {
              if (entry.status === "running") {
                subagent.transcriptOpenEntries.set(entry.itemId, entry);
              } else {
                subagent.transcriptOpenEntries.delete(entry.itemId);
              }
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: providerTurnItemId(nativeItemId),
                  threadId: subagent.childThreadId,
                  runId: null,
                  nodeId: subagent.childRootNodeId,
                  providerThreadId: subagent.task.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef,
                  parentItemId: null,
                  ordinal,
                  status: entry.status,
                  title: entry.title ?? "Thinking",
                  startedAt,
                  completedAt: entry.status === "completed" ? now : null,
                  updatedAt: now,
                  type: "reasoning",
                  text: entry.text,
                  streaming: entry.status === "running",
                },
              });
              return true;
            }
            case "assistant_message": {
              const artifacts = makeSubagentConversationArtifacts({
                messageId: providerMessageId(nativeItemId),
                turnItemId: providerTurnItemId(nativeItemId),
                threadId: subagent.childThreadId,
                rootNodeId: subagent.childRootNodeId,
                providerThreadId: subagent.task.providerThreadId,
                providerTurnId: null,
                nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
                role: "assistant",
                text: entry.text,
                ordinal,
                now: entry.createdAt ?? now,
              });
              subagent.assistantMessages.set(nativeItemId, entry.text);
              subagent.assistantText = entry.text;
              yield* emitProviderEvent({
                type: "message.updated",
                driver,
                message: artifacts.message,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver,
                turnItem: artifacts.turnItem,
              });
              return true;
            }
            case "user_message": {
              const artifacts = makeSubagentConversationArtifacts({
                senderThreadId: subagent.task.threadId,
                messageId: providerMessageId(nativeItemId),
                turnItemId: providerTurnItemId(nativeItemId),
                threadId: subagent.childThreadId,
                rootNodeId: subagent.childRootNodeId,
                providerThreadId: subagent.task.providerThreadId,
                providerTurnId: null,
                nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
                role: "user",
                text: entry.text,
                ordinal,
                now: entry.createdAt ?? now,
              });
              yield* emitProviderEvent({
                type: "message.updated",
                driver,
                message: artifacts.message,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver,
                turnItem: artifacts.turnItem,
              });
              return true;
            }
            case "error": {
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: providerTurnItemId(nativeItemId),
                  threadId: subagent.childThreadId,
                  runId: null,
                  nodeId: subagent.childRootNodeId,
                  providerThreadId: subagent.task.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef,
                  parentItemId: null,
                  ordinal,
                  status: "failed",
                  title: null,
                  startedAt,
                  completedAt: now,
                  updatedAt: now,
                  type: "error",
                  failure: makeProviderFailure({
                    class: "provider_error",
                    message: entry.message,
                  }),
                },
              });
              return true;
            }
            case "tool": {
              const toolCall = entry.toolCall;
              const rawInput = toolCall.data.rawInput;
              const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
              const rawInputRecord = unknownRecord(rawInput);
              const rawOutputRecord = unknownRecord(rawOutput);
              const mcpIdentity = extractMcpToolCallIdentity(toolCall);
              const mcpToolName =
                mcpIdentity === undefined ? undefined : `${mcpIdentity.server}.${mcpIdentity.tool}`;
              const mcpOutput =
                mcpIdentity !== undefined && rawOutput !== undefined
                  ? acpMcpToolCallOutput(rawOutput)
                  : undefined;
              const isRunCode =
                mcpToolName !== undefined &&
                resolveOniMcpToolId(mcpToolName) === RUN_CODE_TOOL_NAME;
              const resolvedRunCode =
                isRunCode && mcpOutput !== undefined
                  ? yield* resolveSubagentRunCodeResult(subagent, nativeItemId, mcpOutput)
                  : undefined;
              const effectiveMcpOutput = resolvedRunCode?.output ?? mcpOutput;
              const rawToolStatus = toolStatus(toolCall.status);
              const baseStatus: ProjectedToolStatus = entry.projectedStatus ?? rawToolStatus;
              const explicitStoppedStatus: "interrupted" | undefined =
                entry.projectedStatus === "interrupted" ? "interrupted" : undefined;
              let runCodeStatus: RunCodeItemStatus | undefined;
              if (isRunCode && (baseStatus === "completed" || baseStatus === "failed")) {
                runCodeStatus =
                  runCodeItemStatus(effectiveMcpOutput) ??
                  subagent.runCodeStatuses.get(nativeItemId);
                if (runCodeStatus !== undefined) {
                  subagent.runCodeStatuses.set(nativeItemId, runCodeStatus);
                }
              }
              const status = resolveProjectedRunCodeToolStatus({
                baseStatus,
                explicitStoppedStatus,
                runCodeStatus,
              });
              if (status === "running" || status === "pending" || status === "waiting") {
                subagent.transcriptOpenEntries.set(entry.itemId, entry);
              } else {
                subagent.transcriptOpenEntries.delete(entry.itemId);
              }
              const completedAt = completedAtForStatus(status, now);
              const title = toolCall.title ?? null;
              const base = {
                id: providerTurnItemId(nativeItemId),
                threadId: subagent.childThreadId,
                runId: null,
                nodeId: subagent.childRootNodeId,
                providerThreadId: subagent.task.providerThreadId,
                providerTurnId: null,
                nativeItemRef,
                parentItemId: null,
                ordinal,
                status,
                title,
                startedAt,
                completedAt,
                updatedAt: now,
              } as const;
              const changes = structuredFileChanges(toolCall);
              const path = changes[0]?.path ?? pathFromToolCall(toolCall);
              const diffText =
                acpToolCallDiffPatch(toolCall.data.content) ?? textFromUnknown(rawOutput);
              const inputVariant =
                typeof rawInputRecord?.variant === "string"
                  ? rawInputRecord.variant.trim().toLowerCase()
                  : "";
              const outputCommand =
                typeof rawOutputRecord?.command === "string" &&
                rawOutputRecord.command.trim().length > 0
                  ? rawOutputRecord.command.trim()
                  : undefined;
              const monitorCommand =
                (typeof rawInputRecord?.command === "string" &&
                rawInputRecord.command.trim().length > 0
                  ? rawInputRecord.command.trim()
                  : undefined) ?? outputCommand;
              const outputIsBashResult =
                typeof rawOutputRecord?.type === "string" &&
                rawOutputRecord.type.trim().toLowerCase() === "bash" &&
                commandExitCode(rawOutput) !== undefined;
              const projectAsCommandExecution = inputVariant === "monitor" || outputIsBashResult;
              const turnItem: OrchestrationV2TurnItem =
                mcpIdentity !== undefined
                  ? {
                      ...base,
                      ...mcpToolPresentation({
                        serverName: mcpIdentity.server,
                        toolName: mcpIdentity.tool,
                        source: unknownRecord(
                          (unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta,
                        )?.source,
                        ownServers: yield* ownMcpServerNames(subagent.task.threadId),
                      }),
                      type: "dynamic_tool",
                      toolName: mcpToolName!,
                      input:
                        mcpIdentity.input ??
                        unknownRecord(rawInputRecord?.arguments) ??
                        rawInputRecord ??
                        {},
                      ...(effectiveMcpOutput === undefined ? {} : { output: effectiveMcpOutput }),
                    }
                  : buildAcpStandardToolTurnItem({
                      base,
                      toolCall,
                      status,
                      title,
                      rawInput,
                      rawInputRecord,
                      rawOutput,
                      changes,
                      path,
                      searchedFile: yield* isSearchedFile(toolCall, path),
                      diffText,
                      monitorCommand,
                      projectAsCommandExecution,
                      inputVariant,
                      // A child's items never wake the parent.
                      completionWake: false,
                    });
              yield* emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
              if (
                isRunCode &&
                (status === "completed" || status === "failed" || status === "interrupted") &&
                !subagent.recordedRunCodeItemStatuses.has(nativeItemId)
              ) {
                subagent.recordedRunCodeItemStatuses.add(nativeItemId);
                if (flavor.onRunCodeItemSettled !== undefined) {
                  yield* flavor.onRunCodeItemSettled(status);
                }
              }
              return true;
            }
          }
        });

        const subagentSiblings = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
          const selfNativeId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
          const active = yield* Ref.get(activeTurn);
          const carryover = yield* Ref.get(carryoverSubagents);
          const pool = [
            ...(active?.subagents.values() ?? []),
            ...(carryover?.subagents ?? []),
            ...(idleOutlivingSubagents.get(subagent.rootSessionId)?.values() ?? []),
          ];
          const seen = new Set<string>([selfNativeId]);
          const siblings: Array<{
            readonly nativeTaskId: string;
            readonly title: string | null;
            readonly prompt: string;
          }> = [];
          for (const candidate of pool) {
            if (candidate.rootSessionId !== subagent.rootSessionId) continue;
            const nativeTaskId =
              candidate.task.nativeTaskRef?.nativeId ?? String(candidate.task.id);
            if (seen.has(nativeTaskId)) continue;
            seen.add(nativeTaskId);
            siblings.push({
              nativeTaskId,
              title: candidate.task.title,
              prompt: candidate.task.prompt,
            });
          }
          return siblings;
        });

        const drainSubagentTranscript = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          finalize: boolean,
          stop?: Deferred.Deferred<void>,
        ) {
          const readTranscript = flavor.readSubagentTranscript;
          if (readTranscript === undefined) return false;
          return yield* subagent.transcriptDrainPermit.withPermit(
            Effect.gen(function* () {
              if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
              const nativeTaskId =
                subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
              const siblings = yield* subagentSiblings(subagent);
              const { entries, model } = yield* readTranscript({
                sessionId: subagent.rootSessionId,
                nativeTaskId,
                childSessionId: subagent.childSessionId,
                launch: { title: subagent.task.title, prompt: subagent.task.prompt },
                siblings,
                finalize,
              }).pipe(Effect.catchCause(() => Effect.succeed({ entries: [], model: undefined })));
              if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
              if (model !== undefined && model !== subagent.task.model) {
                subagent.task = { ...subagent.task, model, updatedAt: yield* DateTime.now };
                yield* emitProviderEvent({
                  type: "subagent.updated",
                  driver,
                  subagent: subagent.task,
                });
              }
              const previousReply = subagent.assistantText;
              let changed = false;
              const seenIds = new Set<string>();
              const latestProjectedKindByChild = new Map<
                string,
                AcpSubagentTranscriptEntry["kind"]
              >();
              for (const entry of entries) {
                if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
                seenIds.add(entry.itemId);
                if (yield* projectSubagentTranscriptEntry(subagent, entry)) {
                  changed = true;
                  subagent.transcriptExecutionEntryIds.add(entry.itemId);
                  latestProjectedKindByChild.set(entry.childKey ?? "", entry.kind);
                }
                if (subagent.transcriptExecutionEntryIds.has(entry.itemId)) {
                  subagent.lastTranscriptEntryKinds.set(entry.childKey ?? "", entry.kind);
                }
              }
              for (const [childKey, kind] of latestProjectedKindByChild) {
                if (kind === "error") {
                  subagent.transcriptTrailingErrorChildKeys.add(childKey);
                } else {
                  subagent.transcriptTrailingErrorChildKeys.delete(childKey);
                }
              }
              if (finalize && subagent.transcriptOpenEntries.size > 0) {
                // Settle open entries that scrolled out of the transcript tail cap before finishing.
                for (const [itemId, openEntry] of subagent.transcriptOpenEntries) {
                  if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
                  if (seenIds.has(itemId)) continue;
                  const settled: AcpSubagentTranscriptEntry =
                    openEntry.kind === "reasoning"
                      ? { ...openEntry, status: "completed" }
                      : openEntry.kind === "tool"
                        ? {
                            ...openEntry,
                            toolCall: { ...openEntry.toolCall, status: "failed" },
                            projectedStatus: "interrupted",
                          }
                        : openEntry;
                  if (yield* projectSubagentTranscriptEntry(subagent, settled)) {
                    changed = true;
                  }
                  subagent.transcriptOpenEntries.delete(itemId);
                }
              }
              if (
                subagent.wakeTranscript === "retry" &&
                subagent.assistantText !== previousReply &&
                subagent.assistantText.length > 0
              ) {
                subagent.task = {
                  ...subagent.task,
                  result: subagent.assistantText,
                  updatedAt: yield* DateTime.now,
                };
                yield* emitProviderEvent({
                  type: "subagent.updated",
                  driver,
                  subagent: subagent.task,
                  sessionScoped: true,
                });
                subagent.wakeTranscript = undefined;
              }
              return changed;
            }),
          );
        });

        const stopSubagentTranscriptFollower = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
        ) {
          const stop = subagent.transcriptFollowerStop;
          subagent.transcriptFollowerStop = undefined;
          subagent.transcriptFollowerStarted = false;
          if (stop !== undefined) {
            yield* Deferred.succeed(stop, undefined).pipe(Effect.ignore);
          }
          const trailingStop = subagent.transcriptTrailingDrainStop;
          subagent.transcriptTrailingDrainStop = undefined;
          subagent.transcriptTrailingDrainStarted = false;
          trailingTranscriptDrains.delete(subagent);
          if (trailingStop !== undefined) {
            yield* Deferred.succeed(trailingStop, undefined).pipe(Effect.ignore);
          }
          if (stop !== undefined || trailingStop !== undefined) {
            yield* subagent.transcriptDrainPermit.withPermit(Effect.void);
          }
        });

        const setSubagentParked = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          parked: boolean,
          sessionScoped: boolean,
        ) {
          subagent.task = {
            ...withSubagentParked(subagent.task, parked),
            updatedAt: yield* DateTime.now,
          };
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
            ...(sessionScoped ? { sessionScoped: true } : {}),
          });
        });

        const stopIdleOutlivingSubagents = Effect.fnUntraced(function* () {
          const subagents = new Set<ActiveAcpSubagent>([
            ...[...idleOutlivingSubagents.values()].flatMap((entries) => [...entries.values()]),
            ...trailingTranscriptDrains,
          ]);
          idleOutlivingSubagents.clear();
          for (const subagent of subagents) {
            if (subagent.task.parked) yield* setSubagentParked(subagent, false, true);
          }
          yield* Effect.forEach(subagents, stopSubagentTranscriptFollower, { discard: true });
        });

        // Starts before the terminal status is emitted, so the run never sees it without this drain pending.
        const startSubagentTrailingTranscriptDrain = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          status: OrchestrationV2Subagent["status"],
          drainOptions?: {
            readonly outlivingFailureReport?: AcpOutlivingSubagentFailureReport | undefined;
          },
        ) {
          const failureReport = drainOptions?.outlivingFailureReport;
          const failedChildKeys =
            status === "failed" && failureReport !== undefined
              ? new Set(failureReport.failures.map((failure) => failure.childKey ?? ""))
              : undefined;
          const cleanSiblingChildKeys =
            status === "failed" && failureReport?.cleanSiblingChildKeys !== undefined
              ? new Set(failureReport.cleanSiblingChildKeys)
              : undefined;
          const allowFailedSiblings =
            status === "failed" &&
            (cleanSiblingChildKeys !== undefined
              ? cleanSiblingChildKeys.size > 0
              : failedChildKeys !== undefined &&
                [...subagent.lastTranscriptEntryKinds.keys()].some(
                  (key) => !failedChildKeys.has(key),
                ));
          const settledOptions = allowFailedSiblings
            ? { failedChildKeys, cleanSiblingChildKeys }
            : undefined;
          if (
            flavor.readSubagentTranscript === undefined ||
            subagent.transcriptTrailingDrainStarted ||
            (status !== "idle" && status !== "completed" && !allowFailedSiblings) ||
            subagentTranscriptRepliesSettled(subagent, settledOptions)
          ) {
            return;
          }
          subagent.transcriptTrailingDrainStarted = true;
          trailingTranscriptDrains.add(subagent);
          const stop = yield* Deferred.make<void>();
          subagent.transcriptTrailingDrainStop = stop;
          yield* Effect.gen(function* () {
            for (const pollMs of ACP_SUBAGENT_TRAILING_DRAIN_POLL_MS) {
              const stopped = yield* Deferred.await(stop).pipe(
                Effect.as(true),
                Effect.timeoutOrElse({
                  duration: Duration.millis(pollMs),
                  orElse: () => Effect.succeed(false),
                }),
              );
              if (stopped) break;
              if (
                subagent.task.status !== "idle" &&
                subagent.task.status !== "completed" &&
                !(allowFailedSiblings && subagent.task.status === "failed")
              ) {
                break;
              }
              const changed = yield* drainSubagentTranscript(subagent, true, stop);
              if (yield* Deferred.isDone(stop)) break;
              if (
                changed &&
                (subagent.task.status === "idle" || subagent.task.status === "completed") &&
                subagent.task.result === null &&
                subagent.assistantText.length > 0
              ) {
                const now = yield* DateTime.now;
                subagent.task = {
                  ...subagent.task,
                  result: subagent.assistantText,
                  updatedAt: now,
                };
                yield* emitProviderEvent({
                  type: "subagent.updated",
                  driver,
                  subagent: subagent.task,
                });
              }
              if (subagentTranscriptRepliesSettled(subagent, settledOptions)) break;
            }
          }).pipe(
            Effect.ignoreCause,
            // Re-emitting the settled subagent makes the run re-check its pending work.
            Effect.ensuring(
              Effect.suspend(() => {
                if (subagent.transcriptTrailingDrainStop !== stop) return Effect.void;
                subagent.transcriptTrailingDrainStop = undefined;
                subagent.transcriptTrailingDrainStarted = false;
                trailingTranscriptDrains.delete(subagent);
                return emitProviderEvent({
                  type: "subagent.updated",
                  driver,
                  subagent: subagent.task,
                });
              }).pipe(Effect.ignoreCause),
            ),
            Effect.forkIn(sessionScope),
          );
        });

        const startSubagentTranscriptFollower = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
        ) {
          if (flavor.readSubagentTranscript === undefined || subagent.transcriptFollowerStarted) {
            return;
          }
          subagent.transcriptFollowerStarted = true;
          const stop = yield* Deferred.make<void>();
          subagent.transcriptFollowerStop = stop;
          yield* Effect.gen(function* () {
            let idleStep = 0;
            while (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
              const changed = yield* drainSubagentTranscript(subagent, false, stop);
              if (yield* Deferred.isDone(stop)) break;
              if (flavor.subagentsOutlivingPrompt !== undefined) {
                const active = yield* Ref.get(activeTurn);
                if (
                  changed ||
                  (active !== null &&
                    active.promptSettled &&
                    !active.finalized &&
                    !active.interrupted &&
                    active.nativeThreadId === subagent.rootSessionId)
                ) {
                  yield* runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      if (
                        (yield* Deferred.isDone(stop)) ||
                        (yield* Ref.get(stoppedRunQuarantine))
                      ) {
                        return;
                      }
                      const current = yield* Ref.get(activeTurn);
                      if (
                        current === null ||
                        current.finalized ||
                        current.interrupted ||
                        current.nativeThreadId !== subagent.rootSessionId
                      ) {
                        return;
                      }
                      yield* reconcileOutlivingSubagents(current, { rearmOnClear: true });
                    }),
                  );
                }
              }
              idleStep = changed
                ? 0
                : Math.min(idleStep + 1, ACP_SUBAGENT_TRANSCRIPT_POLL_MS.length - 1);
              if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) break;
              const pollMs = ACP_SUBAGENT_TRANSCRIPT_POLL_MS[idleStep] ?? 5_000;
              yield* options.testHooks?.onSubagentTranscriptPollState?.("waiting") ?? Effect.void;
              const stopped = yield* Deferred.await(stop).pipe(
                Effect.as(true),
                Effect.timeoutOrElse({
                  duration: Duration.millis(pollMs),
                  orElse: () => Effect.succeed(false),
                }),
              );
              yield* options.testHooks?.onSubagentTranscriptPollState?.("polling") ?? Effect.void;
              if (stopped) break;
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (subagent.transcriptFollowerStop === stop) {
                  subagent.transcriptFollowerStop = undefined;
                  subagent.transcriptFollowerStarted = false;
                }
              }).pipe(
                Effect.andThen(
                  options.testHooks?.onSubagentTranscriptPollState?.("stopped") ?? Effect.void,
                ),
              ),
            ),
            Effect.ignoreCause,
            Effect.forkIn(sessionScope),
          );
        });

        const emitSubagent = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          reported: AcpAdapterSubagentUpdate,
          emitOptions?: {
            readonly outlivingFailureReport?: AcpOutlivingSubagentFailureReport | undefined;
          },
        ) {
          // Providers with cancellation detection already classify their subagent failures.
          const update: AcpAdapterSubagentUpdate =
            flavor.isCancelledToolCall === undefined &&
            context.interrupted &&
            reported.status === "failed"
              ? { ...reported, status: "interrupted" }
              : reported;
          // Hydration uses a new toolCallId but references the original child by subagent_id or task id.
          const existing =
            context.subagents.get(update.nativeTaskId) ??
            (update.childSessionId !== null
              ? context.subagentsBySessionId.get(update.childSessionId)
              : undefined);
          const updateIsTerminal = acpSubagentStatusIsTerminal(update.status);
          if (
            existing !== undefined &&
            acpSubagentStatusIsTerminal(existing.task.status) &&
            !updateIsTerminal
          ) {
            return;
          }
          const parked = update.status === "idle" && update.parked === true;
          if (
            existing !== undefined &&
            existing.task.status === update.status &&
            updateIsTerminal &&
            existing.terminalStatusProjected &&
            (existing.task.parked === true) === parked
          ) {
            return;
          }
          // Empty-prompt hydration must match existing lineage; only spawn ACKs can create it.
          if (existing === undefined) {
            const isHydrationOnly = update.prompt === "" && update.title === null;
            if (isHydrationOnly || update.suppressNormalTool === false) {
              return;
            }
          }
          const now = yield* DateTime.now;
          const nativeTaskId = existing?.task.nativeTaskRef?.nativeId ?? update.nativeTaskId;
          const nativeItemRef = {
            driver,
            nativeId: nativeTaskId,
            strength: "strong" as const,
          };
          const nodeId = existing?.task.id ?? providerNodeId(nativeTaskId);
          const childThreadId =
            existing?.childThreadId ??
            idAllocator.derive.subagentThread({
              driver,
              providerInstanceId: context.input.modelSelection.instanceId,
              nativeThreadId: `${context.nativeThreadId}:task:${nativeTaskId}`,
            });
          const childRootNodeId =
            existing?.childRootNodeId ?? providerNodeId(`${nativeTaskId}:child-root`);
          const turnItemId = existing?.turnItemId ?? providerTurnItemId(nativeTaskId);
          const turnItemOrdinal =
            existing?.turnItemOrdinal ?? (yield* resolveItemOrdinal(context, nativeTaskId));
          const taskStatus = update.status;
          const task: OrchestrationV2Subagent = withSubagentParked(
            {
              ...(existing?.task ?? {
                id: nodeId,
                threadId: context.input.threadId,
                runId: context.input.runId,
                parentNodeId: context.input.rootNodeId,
                origin: "provider_native" as const,
                createdBy: "agent" as const,
                driver,
                providerInstanceId: context.input.modelSelection.instanceId,
                providerThreadId: null,
                childThreadId,
                nativeTaskRef: nativeItemRef,
                prompt: update.prompt,
                title: update.title,
                result: null,
                startedAt: now,
              }),
              model: update.model?.trim() || existing?.task.model || null,
              status: taskStatus,
              result: update.result ?? existing?.task.result ?? null,
              completedAt: acpSubagentStatusIsTerminal(taskStatus)
                ? (existing?.task.completedAt ?? now)
                : null,
              updatedAt: now,
            },
            parked,
          );
          const previousStatus = existing?.task.status;
          const subagent: ActiveAcpSubagent = existing ?? {
            task,
            rootSessionId: context.nativeThreadId,
            childThreadId,
            childRootNodeId,
            turnItemId,
            turnItemOrdinal,
            providerTurnId: context.providerTurnId,
            parentProviderThreadId: context.input.providerThread.id,
            childSessionId: null,
            wakeTranscript: undefined,
            assistantText: "",
            assistantMessages: new Map(),
            pendingAssistantMessages: new Set(),
            childItemOrdinals: new Map(),
            nextChildOrdinal: 101,
            terminalStatusProjected: false,
            waitCalls: new Map(),
            toolState: {
              tools: new Map(),
              toolUpdatesSkipped: new Map(),
              toolStartedAt: new Map(),
            },
            interruptedToolIds: new Set(),
            runCodeStatuses: new Map(),
            runCodeResults: new Map(),
            recordedRunCodeItemStatuses: new Set(),
            toolSessionIds: new Map(),
            transcriptEntryFingerprints: new Map(),
            transcriptStartedAt: new Map(),
            transcriptOpenEntries: new Map(),
            lastTranscriptEntryKinds: new Map(),
            transcriptTrailingErrorChildKeys: new Set(),
            projectedGenericFailureChildKeys: new Set(),
            transcriptExecutionEntryIds: new Set(),
            transcriptDrainPermit: yield* Semaphore.make(1),
            transcriptFollowerStop: undefined,
            transcriptFollowerStarted: false,
            transcriptTrailingDrainStop: undefined,
            transcriptTrailingDrainStarted: false,
            lastOutlivingFailureKey: null,
            lifecycleEpoch: 0,
          };
          subagent.task = task;
          if (update.background === true) subagent.background = true;
          if (previousStatus !== undefined && previousStatus !== taskStatus) {
            subagent.lifecycleEpoch += 1;
          }
          context.subagents.set(nativeTaskId, subagent);

          if (existing === undefined) {
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver,
              appThread: makeSubagentChildThread({
                parentThread: context.input.appThread,
                childThreadId,
                parentNodeId: nodeId,
                activeProviderThreadId: null,
                providerInstanceId: context.input.modelSelection.instanceId,
                modelSelection: {
                  ...context.input.modelSelection,
                  model: task.model ?? context.input.modelSelection.model,
                },
                title: subagentThreadTitle({
                  parentTitle: context.input.appThread.title,
                  title: update.title,
                  prompt: update.prompt,
                  ordinal: context.subagents.size,
                }),
                now,
                createdBy: "agent",
                creationSource: "provider",
              }),
            });
            const promptNativeItemId = `${nativeTaskId}:prompt`;
            const promptArtifacts = makeSubagentConversationArtifacts({
              senderThreadId: context.input.threadId,
              messageId: providerMessageId(promptNativeItemId),
              turnItemId: providerTurnItemId(promptNativeItemId),
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: { driver, nativeId: promptNativeItemId, strength: "weak" },
              role: "user",
              text: update.prompt,
              ordinal: 100,
              now,
            });
            yield* emitProviderEvent({
              type: "message.updated",
              driver,
              message: promptArtifacts.message,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver,
              turnItem: promptArtifacts.turnItem,
            });
          }

          const childSessionId = update.childSessionId;
          if (childSessionId !== null && subagent.childSessionId === null) {
            subagent.childSessionId = childSessionId;
            context.subagentsBySessionId.set(childSessionId, subagent);
            const providerThread = makeProviderThread({
              driver,
              providerInstanceId: context.input.modelSelection.instanceId,
              idAllocator,
              appThreadId: childThreadId,
              providerSessionId: input.providerSessionId,
              nativeThreadId: childSessionId,
              ...(itemIdentityVersion === undefined ? {} : { itemIdentityVersion }),
              forkedFrom: {
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
              },
              now,
            });
            subagent.task = { ...subagent.task, providerThreadId: providerThread.id };
            yield* Ref.update(providerThreadByNativeSessionId, (current) =>
              new Map(current).set(childSessionId, providerThread),
            );
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver,
              providerThread: { ...providerThread, status: "idle" },
            });
            const buffered = context.pendingSubagentNotifications.get(childSessionId) ?? [];
            context.pendingSubagentNotifications.delete(childSessionId);
            yield* Effect.forEach(
              buffered,
              (notification) => projectSubagentNotification(subagent, notification, context),
              { concurrency: 1, discard: true },
            );
          }

          if (acpSubagentStatusIsTerminal(taskStatus)) {
            yield* stopSubagentTranscriptFollower(subagent);
            yield* drainSubagentTranscript(subagent, true);
            const failureReport = emitOptions?.outlivingFailureReport;
            if (failureReport !== undefined) {
              for (let index = 0; index < failureReport.failures.length; index += 1) {
                const failure = failureReport.failures[index]!;
                const childKey = failure.childKey ?? "";
                if (subagent.transcriptTrailingErrorChildKeys.has(childKey)) {
                  if (failure.itemId !== undefined) {
                    subagent.transcriptEntryFingerprints.set(failure.itemId, "native-error");
                  } else {
                    subagent.projectedGenericFailureChildKeys.add(childKey);
                  }
                  continue;
                }
                if (failure.itemId === undefined) {
                  if (subagent.projectedGenericFailureChildKeys.has(childKey)) continue;
                  subagent.projectedGenericFailureChildKeys.add(childKey);
                } else if (subagent.transcriptEntryFingerprints.has(failure.itemId)) {
                  continue;
                }
                const itemId =
                  failure.itemId ??
                  `${childKey.length > 0 ? `${childKey}:` : ""}outliving-error:${subagent.lifecycleEpoch}:${index}`;
                yield* projectSubagentTranscriptEntry(subagent, {
                  kind: "error",
                  itemId,
                  message: failure.message,
                  ...(failure.childKey === undefined ? {} : { childKey: failure.childKey }),
                  ...(failure.occurredAt === undefined ? {} : { createdAt: failure.occurredAt }),
                });
                subagent.lastTranscriptEntryKinds.set(childKey, "error");
              }
            }
            yield* startSubagentTrailingTranscriptDrain(subagent, taskStatus, {
              outlivingFailureReport: failureReport,
            });
          }

          yield* flushSubagentAssistant(subagent);
          // A failed child's result explains the failure; it is not the child's reply.
          if (
            taskStatus !== "running" &&
            reported.status !== "failed" &&
            subagent.assistantText.length === 0 &&
            update.result !== null
          ) {
            yield* emitSubagentAssistant(subagent, update.result);
          }
          const result = update.result ?? subagent.task.result ?? (subagent.assistantText || null);
          const { awaitedByRunId: _awaitedByRunId, ...unawaited } = subagent.task;
          const awaitedByRunId = acpSubagentStatusIsTerminal(taskStatus)
            ? undefined
            : subagent.waitCalls.values().next().value;
          subagent.task = {
            ...unawaited,
            ...(awaitedByRunId === undefined ? {} : { awaitedByRunId }),
            status: taskStatus,
            result,
            completedAt: acpSubagentStatusIsTerminal(taskStatus)
              ? (existing?.task.completedAt ?? now)
              : null,
            updatedAt: now,
          };
          const providerThreadId = subagent.task.providerThreadId;
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: nodeId,
              threadId: context.input.threadId,
              runId: subagent.task.runId,
              parentNodeId: subagent.task.parentNodeId,
              rootNodeId: subagent.task.parentNodeId,
              kind: "subagent",
              status: taskStatus,
              countsForRun: false,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: subagent.task.startedAt,
              completedAt: subagent.task.completedAt,
            },
          });
          yield* emitProviderEvent({ type: "subagent.updated", driver, subagent: subagent.task });
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: childRootNodeId,
              threadId: childThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: childRootNodeId,
              kind: "root_turn",
              status: taskStatus,
              countsForRun: false,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: subagent.task.startedAt,
              completedAt: subagent.task.completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: turnItemId,
              threadId: context.input.threadId,
              runId: subagent.task.runId,
              nodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: turnItemOrdinal,
              status: taskStatus,
              title: subagent.task.title,
              startedAt: subagent.task.startedAt,
              completedAt: subagent.task.completedAt,
              updatedAt: now,
              type: "subagent",
              subagentId: subagent.task.id,
              origin: "provider_native",
              driver,
              providerInstanceId: context.input.modelSelection.instanceId,
              childThreadId,
              prompt: subagent.task.prompt,
              result,
              ...acpSubagentRowBackground(subagent),
            },
          });
          if (flavor.subagentsOutlivingPrompt !== undefined) {
            const sessionIdle = idleOutlivingSubagents.get(subagent.rootSessionId);
            if (
              taskStatus === "idle" ||
              (taskStatus === "failed" && emitOptions?.outlivingFailureReport !== undefined)
            ) {
              subagent.lastOutlivingFailureKey =
                taskStatus === "failed" && emitOptions?.outlivingFailureReport !== undefined
                  ? outlivingFailureReportKey(emitOptions.outlivingFailureReport)
                  : null;
              if (sessionIdle === undefined) {
                idleOutlivingSubagents.set(
                  subagent.rootSessionId,
                  new Map([[nativeTaskId, subagent]]),
                );
              } else {
                sessionIdle.set(nativeTaskId, subagent);
              }
            } else {
              if (taskStatus !== "failed") subagent.lastOutlivingFailureKey = null;
              sessionIdle?.delete(nativeTaskId);
            }
          }
          if (acpSubagentStatusIsTerminal(taskStatus)) {
            subagent.terminalStatusProjected = true;
          } else {
            yield* startSubagentTranscriptFollower(subagent);
          }
        });

        // `waits` names every child a running call holds now; null ends the call, undefined ends all.
        const updateSubagentWaits = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          toolCallId: string | undefined,
          waits: ReadonlyArray<string> | null,
        ) {
          for (const subagent of context.subagents.values()) {
            const wasAwaited = subagent.waitCalls.size > 0;
            if (toolCallId === undefined) {
              subagent.waitCalls.clear();
            } else if (
              waits !== null &&
              subagent.childSessionId !== null &&
              waits.includes(subagent.childSessionId)
            ) {
              subagent.waitCalls.set(toolCallId, context.input.runId);
            } else {
              subagent.waitCalls.delete(toolCallId);
            }
            if (
              wasAwaited === subagent.waitCalls.size > 0 ||
              !acpSubagentStatusBlocksTurnSettlement(subagent.task.status)
            )
              continue;
            yield* emitSubagent(context, {
              nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
              prompt: subagent.task.prompt,
              title: subagent.task.title,
              model: subagent.task.model,
              status: subagent.task.status === "pending" ? "pending" : "running",
              childSessionId: subagent.childSessionId,
              result: subagent.task.result,
              suppressNormalTool: true,
            });
          }
        });

        // Finalize waits for background work; no call of the ended prompt holds the parent.
        const settlePrompt = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: NonNullable<ActiveAcpTurn["promptSettledStatus"]>,
        ) {
          context.promptSettled = true;
          context.promptSettledStatus = status;
          yield* updateSubagentWaits(context, undefined, null);
        });

        // Without an owner the parent turn has settled; only the subagent's own thread is written.
        const projectSubagentSessionUpdate = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          notification: EffectAcpSchema.SessionNotification,
          owner?: ActiveAcpTurn,
        ) {
          const update = notification.update;
          if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
            yield* projectSubagentNotification(subagent, notification, owner);
            return;
          }
          const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
          for (const event of parseSessionUpdateEvent(notification).events) {
            if (event._tag !== "ToolCallUpdated") continue;
            const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
            const subagentUpdate = extractSubagentUpdate(toolCall);
            if (subagentUpdate === undefined) {
              yield* projectSubagentTool(
                subagent,
                notification.sessionId,
                toolCall,
                undefined,
                owner,
              );
            } else if (
              owner !== undefined &&
              (subagentUpdate.nativeTaskId === nativeTaskId ||
                subagentUpdate.childSessionId === notification.sessionId)
            ) {
              yield* emitSubagent(owner, subagentUpdate);
            }
          }
        });
        const nativeChild = (sessionId: string) => {
          let child = nativeChildren.get(sessionId);
          if (child === undefined) {
            child = {
              parentSessionId: null,
              status: "running",
              result: null,
              delegationId: null,
              prompt: "",
              title: null,
              activityUnset: false,
              subagent: undefined,
              owner: undefined,
              pending: [],
            };
            nativeChildren.set(sessionId, child);
          }
          return child;
        };

        const setNativeChildState = Effect.fnUntraced(function* (
          child: AcpNativeChildSession,
          status: AcpNativeChildSession["status"],
          result: string | null,
        ) {
          if (child.status !== "running" && status === "running" && child.subagent !== undefined) {
            yield* flushSubagentAssistant(child.subagent);
            // A new execution replaces its result; live ownership transfers keep their progress.
            child.subagent.task = { ...child.subagent.task, result: null };
            child.subagent.assistantText = "";
            child.subagent.assistantMessages.clear();
            child.subagent.pendingAssistantMessages.clear();
          }
          child.status = status;
          child.result = result;
        });

        const nativeChildOwner = (sessionId: string): AcpNativeChildSession | undefined => {
          const visited = new Set<string>();
          let child = nativeChildren.get(sessionId);
          while (child !== undefined && !visited.has(sessionId)) {
            if (child.subagent !== undefined) return child;
            visited.add(sessionId);
            if (child.parentSessionId === null) return;
            sessionId = child.parentSessionId;
            child = nativeChildren.get(sessionId);
          }
        };

        const hasWorkingDescendant = (sessionId: string) => {
          for (const [id, child] of nativeChildren) {
            if (id === sessionId || child.status !== "running") continue;
            const visited = new Set<string>();
            let parent = child.parentSessionId;
            while (parent !== null && !visited.has(parent)) {
              if (parent === sessionId) return true;
              visited.add(parent);
              parent = nativeChildren.get(parent)?.parentSessionId ?? null;
            }
          }
          return false;
        };

        const publishNativeChildStatus = Effect.fnUntraced(function* (
          child: AcpNativeChildSession,
          status: AcpAdapterSubagentUpdate["status"],
        ) {
          const { subagent, owner } = child;
          if (subagent === undefined || owner === undefined) return;
          if (acpSubagentStatusIsTerminal(status)) yield* terminalizeSubagentTools(subagent);
          yield* emitSubagent(owner, {
            nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
            childSessionId: subagent.childSessionId,
            prompt: subagent.task.prompt,
            title: subagent.task.title,
            model: subagent.task.model,
            status,
            result: child.result,
          });
        });

        const syncNativeChildren = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
        ): Effect.fn.Return<ReadonlySet<AcpNativeChildSession>> {
          const published = new Set<AcpNativeChildSession>();
          const rootSessionId = yield* Ref.get(activeSessionId);
          for (const [sessionId, child] of nativeChildren) {
            if (child.parentSessionId !== rootSessionId) continue;
            // A launch tool keyed by the delegation id claims the child; otherwise the
            // delegation makes the card.
            if (child.subagent === undefined && child.delegationId !== null) {
              const nativeTaskId = child.delegationId;
              const launched = context.subagents.get(nativeTaskId);
              yield* emitSubagent(context, {
                nativeTaskId,
                childSessionId: sessionId,
                prompt: launched?.task.prompt ?? child.prompt,
                title: launched?.task.title ?? child.title,
                model: launched?.task.model ?? null,
                status: "running",
                result: child.result,
              });
              const subagent = context.subagents.get(nativeTaskId);
              if (subagent !== undefined) {
                child.subagent = subagent;
                child.owner = context;
                published.add(child);
              }
            }
            const subagent = child.subagent;
            if (subagent === undefined) continue;
            const newDelegation =
              child.delegationId !== null &&
              child.delegationId !== subagent.task.nativeTaskRef?.nativeId &&
              !subagent.childItemOrdinals.has(`${sessionId}:prompt:${child.delegationId}`);
            if (newDelegation && child.status !== "running")
              yield* setNativeChildState(child, "running", null);
            const hasNativeWork = child.status === "running" || hasWorkingDescendant(sessionId);
            if (
              (hasNativeWork && acpSubagentStatusIsTerminal(subagent.task.status)) ||
              (child.owner !== context &&
                (child.owner?.finalizedStatus !== "completed" || newDelegation) &&
                (hasNativeWork || child.pending.length > 0))
            ) {
              // The ownership event precedes child tools so the old run can detach first.
              child.owner = context;
              if (subagent.task.status !== "running") {
                subagent.lifecycleEpoch += 1;
              }
              subagent.task = {
                ...subagent.task,
                runId: context.input.runId,
                parentNodeId: context.input.rootNodeId,
                status: "running",
                // A settled child unsettles only when its work started after the settle.
                startedAt: acpSubagentStatusIsTerminal(subagent.task.status)
                  ? yield* DateTime.now
                  : subagent.task.startedAt,
                completedAt: null,
              };
              subagent.providerTurnId = context.providerTurnId;
              subagent.turnItemOrdinal = yield* resolveItemOrdinal(
                context,
                subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
              );
              subagent.terminalStatusProjected = false;
              context.subagents.set(
                subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
                subagent,
              );
              context.subagentsBySessionId.set(sessionId, subagent);
              yield* publishNativeChildStatus(child, "running");
              published.add(child);
              for (const [key, tool] of subagent.toolState.tools) {
                const toolSessionId = subagent.toolSessionIds.get(key);
                if (
                  toolSessionId === undefined ||
                  (toolStatus(tool.status) !== "running" && toolStatus(tool.status) !== "pending")
                )
                  continue;
                subagent.toolState.toolUpdatesSkipped.delete(key);
                yield* projectSubagentTool(
                  subagent,
                  toolSessionId,
                  tool,
                  toolStatus(tool.status),
                  context,
                );
              }
            }
            if (
              child.delegationId !== null &&
              child.delegationId !== subagent.task.nativeTaskRef?.nativeId
            ) {
              const nativeItemId = `${sessionId}:prompt:${child.delegationId}`;
              if (!subagent.childItemOrdinals.has(nativeItemId)) {
                const now = yield* DateTime.now;
                const artifacts = makeSubagentConversationArtifacts({
                  senderThreadId: subagent.task.threadId,
                  messageId: providerMessageId(nativeItemId),
                  turnItemId: providerTurnItemId(nativeItemId),
                  threadId: subagent.childThreadId,
                  rootNodeId: subagent.childRootNodeId,
                  providerThreadId: subagent.task.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
                  role: "user",
                  text: child.prompt,
                  ordinal: resolveSubagentChildOrdinal(subagent, nativeItemId),
                  now,
                });
                yield* emitProviderEvent({
                  type: "message.updated",
                  driver,
                  message: artifacts.message,
                });
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver,
                  turnItem: artifacts.turnItem,
                });
              }
            }
          }
          for (const [sessionId, child] of nativeChildren) {
            const owner = nativeChildOwner(sessionId);
            if (owner?.owner !== context && owner?.owner?.finalizedStatus !== "completed") continue;
            for (const notification of child.pending.splice(0))
              yield* projectNativeChildFrame(notification);
            if (
              child.subagent?.childSessionId != null &&
              child.status !== "running" &&
              !hasWorkingDescendant(child.subagent.childSessionId) &&
              !(
                child.subagent.task.status === child.status &&
                acpSubagentStatusIsTerminal(child.status) &&
                child.subagent.terminalStatusProjected
              )
            ) {
              yield* publishNativeChildStatus(child, child.status);
              published.add(child);
            }
          }
          return published;
        });

        const projectNativeChildFrame = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ): Effect.fn.Return<void> {
          const child = nativeChild(notification.sessionId);
          const owner = nativeChildOwner(notification.sessionId);
          const subagent = owner?.subagent;
          if (
            subagent === undefined ||
            owner?.owner === undefined ||
            (owner.owner.finalized && owner.owner.finalizedStatus !== "completed") ||
            (acpSubagentStatusIsTerminal(subagent.task.status) && child.status === "running")
          ) {
            if (child.pending.length < 256) child.pending.push(notification);
            if (subagent !== undefined) {
              const root = yield* Ref.get(activeSessionId);
              if (root !== null) yield* offerContinuationRun(root);
            }
            return;
          }
          const update = notification.update;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            for (const event of parseSessionUpdateEvent(notification).events) {
              if (event._tag === "ToolCallUpdated") {
                const tool = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
                yield* projectSubagentTool(
                  subagent,
                  notification.sessionId,
                  tool,
                  undefined,
                  owner.owner,
                );
              }
            }
          } else {
            yield* projectSubagentNotification(subagent, notification, owner.owner);
          }
        });

        const followNativeChild = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          context: ActiveAcpTurn | null,
        ): Effect.fn.Return<boolean> {
          if (!followsAgentWorkState || flavor.extractSubagentSessionEvent === undefined)
            return false;
          const root = yield* Ref.get(activeSessionId);
          const extracted = flavor.extractSubagentSessionEvent(notification);
          // A message delegates only to an announced child, from its announced parent. Agents
          // also publish a child's reply on the parent's session, addressed to the parent.
          const delegated =
            extracted?.type === "delegation"
              ? nativeChildren.get(extracted.childSessionId)
              : undefined;
          const event =
            extracted?.type === "message" ||
            (extracted?.type === "delegation" &&
              (delegated === undefined ||
                (extracted.parentSessionId !== null &&
                  extracted.parentSessionId !== delegated.parentSessionId)))
              ? undefined
              : extracted;
          if (event !== undefined) {
            if (yield* Ref.get(stoppedRunQuarantine)) return true;
            const known = nativeChildren.has(event.childSessionId);
            const child = nativeChild(event.childSessionId);
            let titleChanged = false;
            if (event.type === "state") {
              // Only the announcement on the parent session sets ownership; a sender does not.
              child.parentSessionId = event.parentSessionId;
              if (event.title !== undefined) {
                child.title = event.title;
                if (child.subagent !== undefined && child.subagent.task.title !== event.title) {
                  child.subagent.task = { ...child.subagent.task, title: event.title };
                  if (acpSubagentStatusIsTerminal(child.subagent.task.status)) {
                    child.subagent.terminalStatusProjected = false;
                  }
                  titleChanged = true;
                }
              }
              if (event.status !== undefined) {
                child.activityUnset = false;
                yield* setNativeChildState(child, event.status, event.result);
              } else if (!known) {
                child.activityUnset = true;
                child.status = "completed";
              }
            } else {
              child.delegationId = event.delegationId;
              child.prompt = event.prompt;
              if (child.activityUnset) {
                child.activityUnset = false;
                child.status = "running";
              }
            }
            const publishedInSync =
              context !== null ? yield* syncNativeChildren(context) : undefined;
            const owner = nativeChildOwner(event.childSessionId);
            let publishedOwner = false;
            if (owner?.subagent !== undefined && owner.owner !== undefined) {
              const sessionId = owner.subagent.childSessionId;
              if (
                owner.status !== "running" &&
                sessionId !== null &&
                !hasWorkingDescendant(sessionId)
              ) {
                if (!publishedInSync?.has(owner)) {
                  yield* publishNativeChildStatus(owner, owner.status);
                  publishedOwner = true;
                }
              } else if (acpSubagentStatusIsTerminal(owner.subagent.task.status)) {
                if (context !== null) yield* syncNativeChildren(context);
                else if (root !== null) yield* offerContinuationRun(root);
              }
            }
            if (
              titleChanged &&
              child.subagent !== undefined &&
              child.owner !== undefined &&
              !acpSubagentStatusIsTerminal(child.subagent.task.status) &&
              !publishedInSync?.has(child) &&
              !(publishedOwner && owner === child)
            ) {
              const currentStatus =
                child.subagent.task.status === "waiting" ? "running" : child.subagent.task.status;
              yield* publishNativeChildStatus(child, currentStatus);
            }
            return true;
          }
          if (
            notification.sessionId === root ||
            notification.sessionId === (yield* Ref.get(loadingSessionId))
          ) {
            if (extracted === undefined || extracted.type === "state") return false;
            // Agents mirror a child's delegation and reply onto the parent; its card shows both.
            const [sender, recipient] =
              extracted.type === "message"
                ? [extracted.senderSessionId, extracted.recipientSessionId]
                : [extracted.parentSessionId, extracted.childSessionId];
            const isChildOf = (child: string | null, parent: string | null) =>
              child !== null &&
              parent !== null &&
              nativeChildren.get(child)?.parentSessionId === parent;
            return isChildOf(sender, recipient) || isChildOf(recipient, sender);
          }
          // Children are announced before their traffic; other sessions keep their own routing.
          if (!nativeChildren.has(notification.sessionId)) return false;
          if (yield* Ref.get(stoppedRunQuarantine)) return true;
          const update = notification.update;
          const trafficChild = nativeChild(notification.sessionId);
          if (trafficChild.activityUnset) {
            trafficChild.activityUnset = false;
            trafficChild.status = "running";
          }
          if (update.sessionUpdate === "state_update") {
            const child = nativeChild(notification.sessionId);
            const unfinishedMessage =
              update.state === "idle" ? acpUnfinishedStopMessage(update.stopReason) : undefined;
            yield* setNativeChildState(
              child,
              update.state !== "idle"
                ? "running"
                : update.stopReason === "error" || unfinishedMessage !== undefined
                  ? "failed"
                  : update.stopReason === "cancelled"
                    ? "cancelled"
                    : "completed",
              update.state === "idle" ? (update.error?.message ?? unfinishedMessage ?? null) : null,
            );
          }
          if (context !== null) yield* syncNativeChildren(context);
          yield* projectNativeChildFrame(notification);
          const owner = nativeChildOwner(notification.sessionId);
          if (
            owner?.subagent?.childSessionId != null &&
            owner.status !== "running" &&
            !hasWorkingDescendant(owner.subagent.childSessionId)
          ) {
            yield* publishNativeChildStatus(owner, owner.status);
          }
          return true;
        });

        const toolOutputText = (toolCall: AcpToolCallState): string => {
          if (typeof toolCall.data.rawOutput === "string") {
            return toolCall.data.rawOutput;
          }
          if (
            typeof (toolCall.data.rawOutput as { text?: unknown } | undefined)?.text === "string"
          ) {
            return String((toolCall.data.rawOutput as { text: string }).text);
          }
          return textFromUnknown(toolCall.data.rawOutput) ?? "";
        };

        const setToolOutputText = (toolCall: AcpToolCallState, text: string): AcpToolCallState => ({
          ...toolCall,
          data: {
            ...toolCall.data,
            rawOutput: {
              type: "Text",
              text,
            },
          },
        });

        const appendToolOutputText = (
          toolCall: AcpToolCallState,
          appendOutput: string,
        ): AcpToolCallState => {
          if (appendOutput.length === 0) return toolCall;
          return setToolOutputText(toolCall, `${toolOutputText(toolCall)}${appendOutput}`);
        };

        const isMonitorEndNoticeText = (text: string): boolean =>
          /Monitor\s+["']?[0-9a-f-]{8,}/i.test(text) && /ended/i.test(text);

        const hasDeferredBackgroundWork = (
          context: ActiveAcpTurn,
          ignoreTool?: (tool: AcpToolCallState) => boolean,
        ): boolean => {
          if (flavor.wakeOnDetachedRequest && agentRequests.size > 0) return true;
          if (flavor.toolOutlivesPrompt !== undefined) {
            // A tool that never started has nothing to report later.
            for (const tool of context.tools.values()) {
              if (ignoreTool?.(tool) === true) continue;
              if (
                toolStatus(tool.status) === "running" &&
                !context.unawaitedToolCallIds.has(tool.toolCallId) &&
                flavor.toolOutlivesPrompt(tool)
              )
                return true;
            }
          }
          if (context.awaitingBackgroundHydration.size > 0) return true;
          if (context.pendingInjectedReport.size > 0) return true;
          for (const [taskId, toolCallId] of context.toolCallIdsByBackgroundTaskId) {
            if (context.persistentBackgroundTaskIds.has(taskId)) continue;
            // Commands are as often a dev server as a wait; only their wake follows up.
            if (context.backgroundCommands.has(taskId)) continue;
            const tool = context.tools.get(toolCallId);
            if (tool === undefined) continue;
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running") return true;
          }
          // finalizeTurn idles these subagents, so waiting on them would never settle.
          if (
            flavor.subagentsIdleOnTurnCompletion === true &&
            flavor.subagentsOutlivingPrompt === undefined
          )
            return false;
          for (const subagent of context.subagents.values()) {
            if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
              return true;
            }
          }
          return false;
        };

        const rearmDeferredFinalize =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveAcpTurn) {
            if (!defersFinalizeForBackgroundWork) return;
            if (!context.promptSettled || context.finalized) return;
            if (hasDeferredBackgroundWork(context)) {
              context.deferredQuietWaitStartedAt = null;
              return;
            }
            yield* scheduleDeferredFinalize(context);
          });

        interface OutlivingSubagentCandidate {
          readonly subagent: ActiveAcpSubagent;
          readonly status: OrchestrationV2Subagent["status"];
          readonly epoch: number;
        }
        type OutlivingSubagentCandidates = ReadonlyMap<string, OutlivingSubagentCandidate>;
        const canIdleOutlivingSubagent = (
          context: ActiveAcpTurn,
          taskId: string,
          subagent: ActiveAcpSubagent,
          allowIdle: boolean,
        ) => {
          if (!allowIdle || subagent.task.status !== "running") return false;
          const launchTool = context.tools.get(taskId);
          return (
            launchTool === undefined ||
            launchTool.status === "completed" ||
            launchTool.status === "failed"
          );
        };

        /** Applies one read of outliving subagents to the open turn: idle, park, unpark, fail, or wake. */
        const applyOutlivingSubagentsReport = Effect.fn("applyOutlivingSubagentsReport")(function* (
          context: ActiveAcpTurn,
          candidates: OutlivingSubagentCandidates,
          reported: AcpOutlivingSubagentState,
          allowIdle: boolean,
        ) {
          const isTurnActive = Effect.map(
            Ref.get(activeTurn),
            (current) => !context.finalized && !context.interrupted && current === context,
          );
          const sessionRevivable = idleOutlivingSubagents.get(context.nativeThreadId);
          const isRevivableOutliving = (taskId: string, subagent: ActiveAcpSubagent) =>
            subagent.task.status === "idle" ||
            (subagent.task.status === "failed" && sessionRevivable?.get(taskId) === subagent);
          const atWork = new Set(reported.atWork);
          const parked = new Set(reported.parked ?? []);
          const ended = new Set(reported.ended ?? []);
          for (const [taskId, candidate] of candidates) {
            if (!(yield* isTurnActive)) return;
            const { subagent } = candidate;
            if (
              subagent.task.status !== candidate.status ||
              subagent.lifecycleEpoch !== candidate.epoch
            ) {
              continue;
            }
            const workers = reported.workerIds?.get(taskId);
            if (workers !== undefined) subagent.workerIds = workers;
            // A worker can finish and park again before the queued wake starts. No running
            // transcript follower will pick up its reply in that case.
            if (
              subagent.wakeTranscript === "pending" &&
              (parked.has(taskId) || ended.has(taskId))
            ) {
              // Mark the retry before reading. If the turn ends during the read, its
              // final drain waits on the same permit until the reply has been published.
              subagent.wakeTranscript = "retry";
              yield* drainSubagentTranscript(subagent, true);
            }
            if (canIdleOutlivingSubagent(context, taskId, subagent, allowIdle)) {
              if (atWork.has(taskId)) continue;
              const failureReport = reported.failed.get(taskId);
              if (failureReport !== undefined && failureReport.failures.length > 0) {
                yield* emitSubagent(
                  context,
                  {
                    nativeTaskId: taskId,
                    prompt: subagent.task.prompt,
                    title: subagent.task.title,
                    model: subagent.task.model,
                    status: "failed",
                    childSessionId: subagent.childSessionId,
                    result: outlivingFailureReportMessage(failureReport),
                  },
                  { outlivingFailureReport: failureReport },
                );
              } else {
                yield* emitSubagent(context, {
                  nativeTaskId: taskId,
                  prompt: subagent.task.prompt,
                  title: subagent.task.title,
                  model: subagent.task.model,
                  status: "idle",
                  childSessionId: subagent.childSessionId,
                  result: null,
                  parked: parked.has(taskId),
                });
              }
              continue;
            }
            if (isRevivableOutliving(taskId, subagent) && atWork.has(taskId)) {
              yield* stopSubagentTranscriptFollower(subagent);
              if (!(yield* isTurnActive)) return;
              if (
                subagent.task.status !== candidate.status ||
                subagent.lifecycleEpoch !== candidate.epoch
              ) {
                continue;
              }
              subagent.wakeTranscript = undefined;
              idleOutlivingSubagents.get(subagent.rootSessionId)?.delete(taskId);
              if (subagent.task.runId !== context.input.runId) {
                subagent.task = {
                  ...subagent.task,
                  runId: context.input.runId,
                  parentNodeId: context.input.rootNodeId,
                };
                subagent.providerTurnId = context.providerTurnId;
                subagent.turnItemOrdinal = yield* resolveItemOrdinal(context, taskId);
              }
              subagent.lifecycleEpoch += 1;
              subagent.lastOutlivingFailureKey = null;
              subagent.task = {
                ...subagent.task,
                status: "running",
                result: null,
                // A settled child unsettles only when its work started after the settle.
                startedAt: yield* DateTime.now,
                completedAt: null,
              };
              subagent.terminalStatusProjected = false;
              yield* flushSubagentAssistant(subagent);
              subagent.assistantText = "";
              subagent.assistantMessages.clear();
              subagent.pendingAssistantMessages.clear();
              subagent.lastTranscriptEntryKinds.clear();
              subagent.transcriptTrailingErrorChildKeys.clear();
              subagent.projectedGenericFailureChildKeys.clear();
              subagent.transcriptExecutionEntryIds.clear();
              context.subagents.set(taskId, subagent);
              if (subagent.childSessionId !== null) {
                context.subagentsBySessionId.set(subagent.childSessionId, subagent);
              }
              yield* emitSubagent(context, {
                nativeTaskId: taskId,
                prompt: subagent.task.prompt,
                title: subagent.task.title,
                model: subagent.task.model,
                status: "running",
                childSessionId: subagent.childSessionId,
                result: null,
              });
              continue;
            }
            if (allowIdle && isRevivableOutliving(taskId, subagent) && !atWork.has(taskId)) {
              const failureReport = reported.failed.get(taskId);
              if (failureReport !== undefined && failureReport.failures.length > 0) {
                const failureKey = outlivingFailureReportKey(failureReport);
                if (
                  subagent.task.status === "failed" &&
                  failureKey === subagent.lastOutlivingFailureKey
                ) {
                  continue;
                }
                yield* stopSubagentTranscriptFollower(subagent);
                if (!(yield* isTurnActive)) return;
                if (
                  subagent.task.status !== candidate.status ||
                  subagent.lifecycleEpoch !== candidate.epoch
                ) {
                  continue;
                }
                if (subagent.task.runId !== context.input.runId) {
                  subagent.task = {
                    ...subagent.task,
                    runId: context.input.runId,
                    parentNodeId: context.input.rootNodeId,
                  };
                  subagent.providerTurnId = context.providerTurnId;
                  subagent.turnItemOrdinal = yield* resolveItemOrdinal(context, taskId);
                }
                subagent.lifecycleEpoch += 1;
                for (const failure of failureReport.failures) {
                  subagent.transcriptTrailingErrorChildKeys.delete(failure.childKey ?? "");
                }
                subagent.task = {
                  ...subagent.task,
                  completedAt: null,
                };
                subagent.terminalStatusProjected = false;
                context.subagents.set(taskId, subagent);
                if (subagent.childSessionId !== null) {
                  context.subagentsBySessionId.set(subagent.childSessionId, subagent);
                }
                yield* emitSubagent(
                  context,
                  {
                    nativeTaskId: taskId,
                    prompt: subagent.task.prompt,
                    title: subagent.task.title,
                    model: subagent.task.model,
                    status: "failed",
                    childSessionId: subagent.childSessionId,
                    result: outlivingFailureReportMessage(failureReport),
                  },
                  { outlivingFailureReport: failureReport },
                );
                continue;
              }
              if (
                subagent.task.status === "failed" &&
                reported.settledClean?.has(taskId) === true
              ) {
                yield* stopSubagentTranscriptFollower(subagent);
                if (!(yield* isTurnActive)) return;
                if (
                  subagent.task.status !== candidate.status ||
                  subagent.lifecycleEpoch !== candidate.epoch
                ) {
                  continue;
                }
                if (subagent.task.runId !== context.input.runId) {
                  subagent.task = {
                    ...subagent.task,
                    runId: context.input.runId,
                    parentNodeId: context.input.rootNodeId,
                  };
                  subagent.providerTurnId = context.providerTurnId;
                  subagent.turnItemOrdinal = yield* resolveItemOrdinal(context, taskId);
                }
                subagent.lifecycleEpoch += 1;
                subagent.lastOutlivingFailureKey = null;
                subagent.task = {
                  ...subagent.task,
                  result: null,
                  completedAt: null,
                };
                subagent.terminalStatusProjected = false;
                yield* flushSubagentAssistant(subagent);
                subagent.assistantText = "";
                subagent.assistantMessages.clear();
                subagent.pendingAssistantMessages.clear();
                subagent.lastTranscriptEntryKinds.clear();
                subagent.transcriptTrailingErrorChildKeys.clear();
                subagent.projectedGenericFailureChildKeys.clear();
                subagent.transcriptExecutionEntryIds.clear();
                context.subagents.set(taskId, subagent);
                if (subagent.childSessionId !== null) {
                  context.subagentsBySessionId.set(subagent.childSessionId, subagent);
                }
                yield* emitSubagent(context, {
                  nativeTaskId: taskId,
                  prompt: subagent.task.prompt,
                  title: subagent.task.title,
                  model: subagent.task.model,
                  status: "idle",
                  childSessionId: subagent.childSessionId,
                  result: null,
                  parked: parked.has(taskId),
                });
                continue;
              }
            }
            // Only a recorded kill or stop unparks; an unreadable roster proves nothing.
            const nextParked =
              parked.has(taskId) || (subagent.task.parked === true && !ended.has(taskId));
            if (
              subagent.task.status === "idle" &&
              !atWork.has(taskId) &&
              (subagent.task.parked === true) !== nextParked
            ) {
              // An earlier run's subagent: that run's subscriber is gone, so persist it directly.
              yield* setSubagentParked(
                subagent,
                nextParked,
                subagent.task.runId !== context.input.runId,
              );
              continue;
            }
          }
        });

        const knownChildSessions = (candidates: OutlivingSubagentCandidates) => {
          const ids = new Map<string, ReadonlyArray<string>>();
          for (const [taskId, { subagent }] of candidates) {
            if (subagent.workerIds !== undefined) ids.set(taskId, subagent.workerIds);
            else if (subagent.childSessionId !== null) ids.set(taskId, [subagent.childSessionId]);
          }
          return ids;
        };

        let parkedSubagentWatcher: object | undefined;
        const parkedSubagentsBySession = () =>
          [...idleOutlivingSubagents].flatMap(([sessionId, entries]) => {
            const parked = [...entries].filter(([, subagent]) => subagent.task.parked === true);
            return parked.length === 0 ? [] : [[sessionId, parked] as const];
          });
        /**
         * Parked subagents can wake or die with no root update. One poller reads off the callback
         * permit and applies the read under it only if the session, turn and subagent are unchanged:
         * a wake rejoins the open turn or offers a continuation, a kill or stop clears the marker.
         */
        const watchParkedSubagents = Effect.suspend(() => {
          const readSubagents = flavor.subagentsOutlivingPrompt;
          if (
            readSubagents === undefined ||
            parkedSubagentWatcher !== undefined ||
            parkedSubagentsBySession().length === 0
          ) {
            return Effect.void;
          }
          const watcher = {};
          parkedSubagentWatcher = watcher;
          return Effect.gen(function* () {
            while (true) {
              yield* options.testHooks?.onParkedSubagentPollState?.("waiting") ?? Effect.void;
              yield* Effect.sleep(Duration.millis(ACP_PARKED_SUBAGENT_POLL_MS));
              yield* options.testHooks?.onParkedSubagentPollState?.("polling") ?? Effect.void;
              const sessions = parkedSubagentsBySession();
              if (sessions.length === 0) return;
              for (const [sessionId, parked] of sessions) {
                const generation = yield* Ref.get(continuationGeneration);
                const turn = yield* Ref.get(activeTurn);
                const candidates: OutlivingSubagentCandidates = new Map(
                  parked.map(([taskId, subagent]) => [
                    taskId,
                    { subagent, status: subagent.task.status, epoch: subagent.lifecycleEpoch },
                  ]),
                );
                const childSessionIds = knownChildSessions(candidates);
                const reported = yield* readSubagents({
                  sessionId,
                  nativeTaskIds: [...candidates.keys()],
                  childSessionIds,
                  parkedChildrenOnly: true,
                });
                const reportedParked = reported.parked ?? [];
                const reportedEnded = reported.ended ?? [];
                // A cancelled offer can leave a reply pending after its worker has parked again.
                const pendingReply = (taskId: string) =>
                  candidates.get(taskId)?.subagent.wakeTranscript === "pending";
                if (
                  reported.atWork.length === 0 &&
                  reportedEnded.length === 0 &&
                  reported.failed.size === 0 &&
                  !reportedParked.some(pendingReply)
                ) {
                  continue;
                }
                yield* runtimeCallbackPermit.withPermit(
                  Effect.gen(function* () {
                    if (
                      (yield* Ref.get(stoppedRunQuarantine)) ||
                      (yield* Ref.get(activeSessionId)) !== sessionId ||
                      (yield* Ref.get(continuationGeneration)) !== generation ||
                      (yield* Ref.get(activeTurn)) !== turn
                    ) {
                      return;
                    }
                    const unchanged = new Map(
                      [...candidates].filter(
                        ([taskId, { subagent, status, epoch }]) =>
                          idleOutlivingSubagents.get(sessionId)?.get(taskId) === subagent &&
                          subagent.task.status === status &&
                          subagent.task.parked === true &&
                          subagent.lifecycleEpoch === epoch &&
                          (subagent.workerIds === undefined ||
                            subagent.workerIds === childSessionIds.get(taskId)),
                      ),
                    );
                    if (turn !== null) {
                      if (turn.nativeThreadId === sessionId) {
                        yield* applyOutlivingSubagentsReport(turn, unchanged, reported, false);
                      }
                      return;
                    }
                    let sawWake = false;
                    for (const [taskId, { subagent }] of unchanged) {
                      const ended = reportedEnded.includes(taskId);
                      const hasFailure = (reported.failed.get(taskId)?.failures.length ?? 0) > 0;
                      if (pendingReply(taskId) && (ended || reportedParked.includes(taskId))) {
                        // Let the turn subscriber receive the final reply before we stop watching.
                        sawWake = true;
                      } else if (hasFailure) {
                        subagent.wakeTranscript = "pending";
                        sawWake = true;
                      } else if (ended) {
                        yield* setSubagentParked(subagent, false, true);
                      } else if (reported.atWork.includes(taskId)) {
                        subagent.wakeTranscript = "pending";
                        sawWake = true;
                      }
                    }
                    if (sawWake) {
                      yield* withPendingWakeHandoff(offerContinuationRun(sessionId, "worker"));
                    }
                  }),
                );
              }
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (parkedSubagentWatcher === watcher) parkedSubagentWatcher = undefined;
              }).pipe(
                Effect.andThen(
                  options.testHooks?.onParkedSubagentPollState?.("stopped") ?? Effect.void,
                ),
              ),
            ),
            Effect.ignoreCause,
            Effect.forkIn(sessionScope, { startImmediately: true }),
            Effect.asVoid,
          );
        });

        reconcileOutlivingSubagents = Effect.fn("AcpAdapter.reconcileOutlivingSubagents")(
          function* (
            context: ActiveAcpTurn,
            reconcileOptions?: {
              readonly allowIdle?: boolean;
              readonly rearmOnClear?: boolean;
            },
          ) {
            if (flavor.subagentsOutlivingPrompt === undefined) return;
            const isTurnActive = Effect.map(
              Ref.get(activeTurn),
              (current) => !context.finalized && !context.interrupted && current === context,
            );
            if (!(yield* isTurnActive)) return;
            const allowIdle = reconcileOptions?.allowIdle !== false;
            const hadDeferredWork =
              reconcileOptions?.rearmOnClear === true && hasDeferredBackgroundWork(context);
            const nativeTaskId = (subagent: ActiveAcpSubagent) =>
              subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
            if (flavor.outlivingSubagentsAtWork !== undefined) {
              const carryover = yield* Ref.get(carryoverSubagents);
              const tracked = new Set([
                ...context.subagents.keys(),
                ...(idleOutlivingSubagents.get(context.nativeThreadId)?.keys() ?? []),
                ...(carryover?.sessionId === context.nativeThreadId
                  ? carryover.subagents.map(nativeTaskId)
                  : []),
              ]);
              const atWork = yield* flavor.outlivingSubagentsAtWork({
                sessionId: context.nativeThreadId,
              });
              for (const child of atWork) {
                if (
                  tracked.has(child.nativeTaskId) ||
                  context.subagentsBySessionId.has(child.childSessionId)
                ) {
                  continue;
                }
                if (!(yield* isTurnActive)) return;
                yield* emitSubagent(context, {
                  ...child,
                  model: null,
                  status: child.parked === true ? "idle" : "running",
                  result: null,
                });
              }
            }
            const sessionRevivable = idleOutlivingSubagents.get(context.nativeThreadId);
            const isRevivableOutliving = (taskId: string, subagent: ActiveAcpSubagent) =>
              subagent.task.status === "idle" ||
              (subagent.task.status === "failed" && sessionRevivable?.get(taskId) === subagent);
            const candidates = new Map<string, OutlivingSubagentCandidate>();
            for (const subagent of context.subagents.values()) {
              const taskId = nativeTaskId(subagent);
              if (
                canIdleOutlivingSubagent(context, taskId, subagent, allowIdle) ||
                isRevivableOutliving(taskId, subagent)
              ) {
                candidates.set(taskId, {
                  subagent,
                  status: subagent.task.status,
                  epoch: subagent.lifecycleEpoch,
                });
              }
            }
            for (const [taskId, subagent] of sessionRevivable ?? []) {
              if (!candidates.has(taskId) && isRevivableOutliving(taskId, subagent)) {
                candidates.set(taskId, {
                  subagent,
                  status: subagent.task.status,
                  epoch: subagent.lifecycleEpoch,
                });
              }
            }
            if (candidates.size === 0) return;
            const reported = yield* flavor.subagentsOutlivingPrompt({
              sessionId: context.nativeThreadId,
              nativeTaskIds: [...candidates.keys()],
              childSessionIds: knownChildSessions(candidates),
              parkedTaskIds: [...candidates]
                .filter(([, { subagent }]) => subagent.task.parked)
                .map(([id]) => id),
            });
            yield* applyOutlivingSubagentsReport(context, candidates, reported, allowIdle);
            yield* watchParkedSubagents;
            if (hadDeferredWork && (yield* isTurnActive) && !hasDeferredBackgroundWork(context)) {
              yield* rearmDeferredFinalize(context);
            }
          },
        );

        const hasSurvivingBackgroundWork = (context: ActiveAcpTurn): boolean =>
          [...context.toolCallIdsByBackgroundTaskId.values()].some((toolCallId) => {
            const tool = context.tools.get(toolCallId);
            const status = tool === undefined ? undefined : toolStatus(tool.status);
            return status === "pending" || status === "running";
          }) ||
          [...context.subagents.values()].some((subagent) =>
            acpSubagentStatusBlocksTurnSettlement(subagent.task.status),
          );

        // let breaks circular inference from monitor hydration re-entry.
        let emitTool: (
          context: ActiveAcpTurn,
          incoming: AcpToolCallState,
          projectedStatus?: ProjectedToolStatus,
          rawPayload?: unknown,
        ) => Effect.Effect<void> = () => Effect.void;

        const markAwaitingBackgroundHydration =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
            if (context.awaitingBackgroundHydration.has(taskId)) return;
            context.awaitingBackgroundHydration.add(taskId);
            yield* Effect.gen(function* () {
              yield* Effect.sleep("60000 millis");
              if (context.finalized || !context.awaitingBackgroundHydration.has(taskId)) return;
              context.awaitingBackgroundHydration.delete(taskId);
              const toolCallId = context.toolCallIdsByBackgroundTaskId.get(taskId);
              const tool = toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
              if (tool !== undefined) {
                const status = toolStatus(tool.status);
                if (status === "pending" || status === "running") {
                  yield* emitTool(context, { ...tool, status: "completed" });
                }
              }
              yield* rearmDeferredFinalize(context);
            }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
          });

        const markPendingInjectedReport =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
            if (!context.promptSettled) return;
            if (context.pendingInjectedReport.has(taskId)) return;
            context.pendingInjectedReport.add(taskId);
            yield* Effect.gen(function* () {
              yield* Effect.sleep("25000 millis");
              if (context.finalized || !context.pendingInjectedReport.has(taskId)) return;
              context.pendingInjectedReport.delete(taskId);
              yield* rearmDeferredFinalize(context);
            }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
          });

        const clearMidTurnUnreportedTaskIds = (taskIds: ReadonlyArray<string>) =>
          Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
            let next: Set<string> | null = null;
            for (const taskId of taskIds) {
              if (!current.has(taskId)) continue;
              if (next === null) next = new Set(current);
              next.delete(taskId);
            }
            return next ?? current;
          });

        emitTool = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          incoming: AcpToolCallState,
          projectedStatus?: ProjectedToolStatus,
          rawPayload?: unknown,
        ) {
          const previous = context.tools.get(incoming.toolCallId);
          const merged = mergeToolCallState(previous, incoming);
          const normalized = flavor.normalizeToolCall?.(merged) ?? merged;
          const backgroundTaskId = flavor.extractBackgroundTaskId?.(normalized);
          const backgroundCommandTaskId =
            flavor.isBackgroundCommandTool?.(normalized) === true
              ? backgroundTaskId
              : previous?.backgroundCommandTaskId;
          if (
            backgroundCommandTaskId !== undefined &&
            !context.backgroundCommands.has(backgroundCommandTaskId)
          ) {
            context.backgroundCommands.set(backgroundCommandTaskId, null);
          }
          const completion =
            context.promptSettled && backgroundCommandTaskId !== undefined
              ? (context.backgroundCommands.get(backgroundCommandTaskId) ?? undefined)
              : undefined;
          // Preserve hydrated output; only a replayed start ACK needs its output restored.
          const toolCall =
            completion === undefined
              ? normalized
              : {
                  ...(backgroundTaskId === undefined || completion.output === undefined
                    ? normalized
                    : setToolOutputText(normalized, completion.output)),
                  status: completion.status,
                };
          context.tools.set(
            toolCall.toolCallId,
            backgroundCommandTaskId === undefined
              ? toolCall
              : { ...toolCall, backgroundCommandTaskId },
          );
          // A failure racing Stop needs the provider's cancellation signal before relabeling it.
          const previousStatus = previous === undefined ? undefined : toolStatus(previous.status);
          if (
            context.interrupted &&
            toolCall.status === "failed" &&
            flavor.isCancelledToolCall?.(rawPayload) === true &&
            (previousStatus === undefined ||
              previousStatus === "pending" ||
              previousStatus === "running" ||
              previousStatus === "waiting")
          ) {
            context.stoppedToolCallIds.add(toolCall.toolCallId);
          }
          const stoppedStatus: "interrupted" | undefined =
            projectedStatus === "interrupted" ||
            (toolCall.status === "failed" && context.stoppedToolCallIds.has(toolCall.toolCallId))
              ? "interrupted"
              : undefined;
          if (flavor.extractSubagentWait !== undefined) {
            const callStatus = stoppedStatus ?? projectedStatus ?? toolStatus(toolCall.status);
            yield* updateSubagentWaits(
              context,
              toolCall.toolCallId,
              callStatus === "pending" || callStatus === "running"
                ? flavor.extractSubagentWait(toolCall)
                : null,
            );
          }
          if (
            followsAgentWorkState &&
            projectedStatus === undefined &&
            flavor.isProvisionalSubagentTool?.(toolCall)
          ) {
            yield* rearmDeferredFinalize(context);
            return;
          }
          if (backgroundTaskId !== undefined) {
            context.toolCallIdsByBackgroundTaskId.set(backgroundTaskId, toolCall.toolCallId);
            if (flavor.isPersistentBackgroundTool?.(toolCall) === true) {
              context.persistentBackgroundTaskIds.add(backgroundTaskId);
            }
            const backgroundStatus = projectedStatus ?? toolStatus(toolCall.status);
            yield* setBackgroundTaskRunning(
              backgroundTaskId,
              backgroundStatus === "pending" || backgroundStatus === "running",
            );
            if (
              !context.promptSettled &&
              backgroundStatus !== "pending" &&
              backgroundStatus !== "running"
            ) {
              yield* Ref.update(handledBackgroundTaskIdsInActiveTurn, (current) =>
                new Set(current).add(backgroundTaskId),
              );
              yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
                if (!current.has(backgroundTaskId)) return current;
                const next = new Set(current);
                next.delete(backgroundTaskId);
                return next;
              });
            }
          }

          const backgroundCompletions =
            projectedStatus === undefined
              ? (flavor.extractBackgroundTaskCompletion?.(toolCall) ?? [])
              : [];
          let hydratedRegisteredMonitor = false;
          for (const backgroundCompletion of backgroundCompletions) {
            yield* applyBackgroundTaskMutationRunning(backgroundCompletion);
            if (backgroundCompletion.status !== "running") {
              yield* Ref.update(handledBackgroundTaskIdsInActiveTurn, (current) =>
                new Set(current).add(backgroundCompletion.taskId),
              );
              yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
                if (!current.has(backgroundCompletion.taskId)) return current;
                const next = new Set(current);
                next.delete(backgroundCompletion.taskId);
                return next;
              });
            }
            if (backgroundCompletion.status !== "running") {
              context.awaitingBackgroundHydration.delete(backgroundCompletion.taskId);
            }
            const owner = context.toolCallIdsByBackgroundTaskId.has(backgroundCompletion.taskId)
              ? context
              : ((yield* detachedBackgroundCommandTurn(backgroundCompletion.taskId)) ?? context);
            const targetToolCallId = owner.toolCallIdsByBackgroundTaskId.get(
              backgroundCompletion.taskId,
            );
            if (targetToolCallId !== undefined) {
              hydratedRegisteredMonitor = true;
            }
            const target =
              targetToolCallId !== undefined ? owner.tools.get(targetToolCallId) : undefined;
            if (target !== undefined && target.toolCallId !== toolCall.toolCallId) {
              const nextStatus =
                backgroundCompletion.status === "running"
                  ? ("inProgress" as const)
                  : backgroundCompletion.status === "failed"
                    ? ("failed" as const)
                    : ("completed" as const);
              const hydrated =
                backgroundCompletion.appendOutput.length > 0
                  ? isMonitorEndNoticeText(toolOutputText(target)) ||
                    toolOutputText(target).trim().length === 0
                    ? setToolOutputText(
                        { ...target, status: nextStatus },
                        backgroundCompletion.appendOutput,
                      )
                    : appendToolOutputText(
                        { ...target, status: nextStatus },
                        backgroundCompletion.appendOutput,
                      )
                  : { ...target, status: nextStatus };
              // BackgroundTaskStarted normalization can reopen this row, so keep the
              // completion for settlement when no task_completed recorded one.
              if (
                backgroundCompletion.status !== "running" &&
                owner.backgroundCommands.get(backgroundCompletion.taskId) === null
              ) {
                owner.backgroundCommands.set(backgroundCompletion.taskId, {
                  status: backgroundCompletion.status,
                  output: toolOutputText(hydrated),
                });
              }
              yield* emitTool(owner, hydrated);
            }
          }

          // Monitor TaskOutput resembles subagent hydration; do not invent a subagent.
          const subagentUpdate = hydratedRegisteredMonitor
            ? undefined
            : extractSubagentUpdate(toolCall);
          if (subagentUpdate !== undefined) {
            const existingSubagent =
              context.subagents.get(subagentUpdate.nativeTaskId) ??
              (subagentUpdate.childSessionId !== null
                ? context.subagentsBySessionId.get(subagentUpdate.childSessionId)
                : undefined);
            if (
              existingSubagent === undefined &&
              !(subagentUpdate.prompt === "" && subagentUpdate.title === null) &&
              subagentUpdate.suppressNormalTool !== false
            ) {
              yield* closeTextStreamsForNewTool(context);
            }
            yield* emitSubagent(
              context,
              stoppedStatus === "interrupted" && subagentUpdate.status === "failed"
                ? { ...subagentUpdate, status: "interrupted" }
                : subagentUpdate,
            );
            if (followsAgentWorkState) yield* syncNativeChildren(context);
            if (subagentUpdate.suppressNormalTool !== false) {
              if (
                !context.finalized &&
                !context.interrupted &&
                stoppedStatus === undefined &&
                previousStatus !== "completed" &&
                toolStatus(toolCall.status) === "completed"
              ) {
                context.promptCompletedToolSequence = context.promptSequence;
              }
              yield* rearmDeferredFinalize(context);
              return;
            }
          }
          if (
            projectedStatus === undefined &&
            stoppedStatus === undefined &&
            !shouldPersistToolUpdate(
              context,
              toolCall.toolCallId,
              previous,
              toolCall,
              merged.status,
            )
          ) {
            yield* rearmDeferredFinalize(context);
            return;
          }
          const rawInput = toolCall.data.rawInput;
          const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
          const mcpIdentity = extractMcpToolCallIdentity(toolCall, {
            embeddedTerminalCommands: embeddedTerminalCommands(
              context.nativeThreadId,
              toolCall.toolCallId,
            ),
          });
          const isCompactionTool = toolCall.toolCallId.startsWith("acp-compaction:");
          const mcpToolName =
            !isCompactionTool && mcpIdentity !== undefined
              ? `${mcpIdentity.server}.${mcpIdentity.tool}`
              : undefined;
          const resolvedOniTool =
            mcpToolName === undefined ? null : resolveOniMcpToolId(mcpToolName);
          const rawToolStatus = toolStatus(toolCall.status);
          const baseStatus: ProjectedToolStatus = projectedStatus ?? rawToolStatus;
          const explicitStoppedStatus: "interrupted" | undefined =
            stoppedStatus ??
            (flavor.isCancelledToolCall === undefined
              ? stoppedToolStatus(context, toolCall)
              : undefined);
          let resolvedMcpOutput =
            mcpToolName !== undefined && rawOutput !== undefined
              ? acpMcpToolCallOutput(rawOutput)
              : undefined;
          let runCodeStatus: RunCodeItemStatus | undefined;
          if (
            resolvedOniTool === RUN_CODE_TOOL_NAME &&
            (baseStatus === "completed" || baseStatus === "failed")
          ) {
            const resolvedRunCode = yield* resolveRunCodeResult(
              context,
              toolCall.toolCallId,
              resolvedMcpOutput,
            );
            resolvedMcpOutput = resolvedRunCode.output;
            runCodeStatus =
              runCodeItemStatus(resolvedRunCode.output) ??
              runCodeItemStatus(resolvedRunCode.envelope) ??
              context.runCodeStatuses.get(toolCall.toolCallId);
            if (runCodeStatus !== undefined) {
              context.runCodeStatuses.set(toolCall.toolCallId, runCodeStatus);
            }
          }
          const runCodeStopped =
            runCodeStatus === "failed" &&
            (context.stoppedToolCallIds.has(toolCall.toolCallId) ||
              (flavor.isCancelledToolCall === undefined && context.interrupted));
          const status = resolveProjectedRunCodeToolStatus({
            baseStatus,
            explicitStoppedStatus,
            runCodeStopped,
            runCodeStatus,
          });
          if (
            !context.finalized &&
            !context.interrupted &&
            !isCompactionTool &&
            previousStatus !== "completed" &&
            status === "completed"
          ) {
            context.promptCompletedToolSequence = context.promptSequence;
          }
          const now = yield* DateTime.now;
          const nativeItemId = `${context.nativeThreadId}:tool:${toolCall.toolCallId}`;
          if (!context.itemOrdinals.has(nativeItemId)) {
            yield* closeTextStreamsForNewTool(context);
          }
          const ordinal = yield* resolveItemOrdinal(context, nativeItemId);
          const nodeId = providerNodeId(nativeItemId);
          const turnItemId = providerTurnItemId(nativeItemId);
          const nativeItemRef = {
            driver,
            nativeId: toolCall.toolCallId,
            strength: "strong" as const,
          };
          const startedAt = context.toolStartedAt.get(toolCall.toolCallId) ?? now;
          context.toolStartedAt.set(toolCall.toolCallId, startedAt);
          const completedAt = completedAtForStatus(status, now);
          const title = toolCall.title ?? null;
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            ...(context.terminalEmitted ? { sessionScoped: true } : {}),
            node: {
              id: nodeId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              parentNodeId: context.input.rootNodeId,
              rootNodeId: context.input.rootNodeId,
              kind: "tool_call",
              status: nodeStatus(status),
              countsForRun: true,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            },
          });

          const base = {
            id: turnItemId,
            threadId: context.input.threadId,
            runId: context.input.runId,
            nodeId,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status,
            title,
            startedAt,
            completedAt,
            updatedAt: now,
          } as const;
          const changes = structuredFileChanges(toolCall);
          const path = changes[0]?.path ?? pathFromToolCall(toolCall);
          const diffText =
            acpToolCallDiffPatch(toolCall.data.content) ?? textFromUnknown(rawOutput);
          const rawInputRecord = unknownRecord(rawInput);
          const inputVariant =
            typeof rawInputRecord?.variant === "string"
              ? rawInputRecord.variant.trim().toLowerCase()
              : "";
          const rawOutputRecord = unknownRecord(rawOutput);
          const outputCommand =
            typeof rawOutputRecord?.command === "string" &&
            rawOutputRecord.command.trim().length > 0
              ? rawOutputRecord.command.trim()
              : undefined;
          const monitorCommand =
            (typeof rawInputRecord?.command === "string" && rawInputRecord.command.trim().length > 0
              ? rawInputRecord.command.trim()
              : undefined) ?? outputCommand;
          const outputIsBashResult =
            typeof rawOutputRecord?.type === "string" &&
            rawOutputRecord.type.trim().toLowerCase() === "bash" &&
            commandExitCode(rawOutput) !== undefined;
          const projectAsCommandExecution = inputVariant === "monitor" || outputIsBashResult;
          let turnItem: OrchestrationV2TurnItem;
          if (isCompactionTool) {
            const summary =
              (status === "failed" ? textFromUnknown(toolCall.data.compactionError) : undefined) ||
              textFromUnknown(rawOutput);
            const compactionTitle =
              status === "failed"
                ? "Context compaction failed"
                : status === "interrupted"
                  ? "Context compaction stopped"
                  : base.title;
            turnItem = {
              ...base,
              title: compactionTitle,
              type: "compaction",
              driver,
              ...(summary === undefined ? {} : { summary }),
              ...(context.contextUsage?.usedTokens === undefined
                ? {}
                : { beforeTokenCount: context.contextUsage.usedTokens }),
            };
            if (status === "completed") {
              context.contextUsage = null;
              yield* Ref.update(contextUsageBySessionId, (current) => {
                const updated = new Map(current);
                updated.delete(context.nativeThreadId);
                return updated;
              });
              // A completion projected at turn end must not swallow the agent's later real one.
              yield* markSessionCompacted(
                context.nativeThreadId,
                projectedStatus === undefined
                  ? toolCall.toolCallId.slice("acp-compaction:".length)
                  : undefined,
              );
            }
          } else if (mcpIdentity !== undefined) {
            const toolName = mcpToolName!;
            const input =
              mcpIdentity.input ?? unknownRecord(rawInputRecord?.arguments) ?? rawInputRecord ?? {};
            let output = resolvedMcpOutput;
            const isHtmlRender = resolvedOniTool === HTML_RENDER_TOOL_NAME;
            const isError =
              compactDynamicToolOutput(output)?.isError === true ||
              compactDynamicToolOutput(rawOutputRecord?.result)?.isError === true;
            // run_code keeps its own result; the server captures no copy of it.
            const callInputKey =
              resolvedOniTool !== null && !isHtmlRender && resolvedOniTool !== RUN_CODE_TOOL_NAME
                ? `${toolCall.toolCallId}\0${resolvedOniTool}\0${McpProviderSessions.hashToolInput(input)}`
                : undefined;
            if (
              status === "completed" &&
              resolvedOniTool !== null &&
              callInputKey !== undefined &&
              isError
            ) {
              // Unwrapping `{ result: { isError: true, content/structuredContent } }` drops the
              // error flag (and diagnostic content when structuredContent is also present);
              // preserve the diagnostic error envelope and remember it across summary replays.
              const rawResult = unknownRecord(rawOutputRecord?.result);
              if (compactDynamicToolOutput(output)?.isError !== true) {
                output =
                  rawResult !== undefined && compactDynamicToolOutput(rawResult)?.isError === true
                    ? rawResult
                    : output === undefined
                      ? { isError: true }
                      : Array.isArray(output)
                        ? { isError: true, content: output }
                        : typeof output === "object" && output !== null
                          ? { ...(output as Record<string, unknown>), isError: true }
                          : { isError: true, content: [{ type: "text", text: String(output) }] };
              }
              context.blockedInputRecoveryKeys.add(callInputKey);
              context.claimedToolResults.set(callInputKey, output);
            }
            if (
              resolvedOniTool !== null &&
              (status === "failed" || (status === "completed" && isError))
            ) {
              // A failed call may have completed on Onicode's MCP server before the provider lost its result.
              if (isHtmlRender) {
                if (previous?.status !== "failed" && previous?.status !== "completed") {
                  yield* mcpSessions.takeHtmlRender(
                    context.input.threadId,
                    input,
                    htmlRenderFromToolItem({ toolName, output }),
                  );
                }
              } else if (callInputKey !== undefined) {
                const reportedError = compactOniMcpToolOutput(resolvedOniTool, output);
                context.blockedInputRecoveryKeys.add(callInputKey);
                // Only drain when the failed call reported an explicit output to match;
                // a bare failure without output must not consume a sibling's cached record.
                if (
                  !context.drainedToolResultKeys.has(callInputKey) &&
                  reportedError !== undefined
                ) {
                  const drained = yield* mcpSessions.takeToolResult(
                    context.input.threadId,
                    resolvedOniTool,
                    input,
                    reportedError,
                  );
                  if (drained !== undefined) {
                    context.drainedToolResultKeys.add(callInputKey);
                  }
                }
              }
            }
            if (status === "completed" && isHtmlRender && !isError) {
              const reportedPage = htmlRenderFromToolItem({ toolName, output });
              // Antigravity replaces MCP results with summaries, including on repeated completions.
              const previousPage = htmlRenderFromToolItem({
                toolName,
                output: acpMcpToolCallOutput(previous?.data.rawOutput ?? previous?.data.content),
              });
              const page = reportedPage
                ? yield* mcpSessions.takeHtmlRender(context.input.threadId, input, reportedPage)
                : (previousPage ??
                  (yield* mcpSessions.takeHtmlRender(context.input.threadId, input)));
              if (reportedPage === undefined && page !== undefined) {
                output = { htmlRender: page };
                context.tools.set(toolCall.toolCallId, {
                  ...toolCall,
                  data: { ...toolCall.data, rawOutput: output },
                });
              }
            }
            if (
              status === "completed" &&
              resolvedOniTool !== null &&
              callInputKey !== undefined &&
              !isError
            ) {
              const reportedOutput = compactOniMcpToolOutput(resolvedOniTool, output);
              // ACP runtimes may omit or summarize MCP results, including across repeated or
              // interleaved in_progress updates. Claims are keyed by (callId, tool, inputHash).
              const claimedOutput = context.claimedToolResults.get(callInputKey);
              if (reportedOutput !== undefined) {
                context.claimedToolResults.set(callInputKey, reportedOutput);
                if (!context.drainedToolResultKeys.has(callInputKey)) {
                  const drained = yield* mcpSessions.takeToolResult(
                    context.input.threadId,
                    resolvedOniTool,
                    input,
                    reportedOutput,
                  );
                  if (drained !== undefined) {
                    context.drainedToolResultKeys.add(callInputKey);
                  }
                }
              } else {
                let recoveredOutput = claimedOutput;
                if (
                  recoveredOutput === undefined &&
                  projectedStatus === undefined &&
                  !context.blockedInputRecoveryKeys.has(callInputKey) &&
                  !context.attemptedInputRecoveryKeys.has(callInputKey)
                ) {
                  context.attemptedInputRecoveryKeys.add(callInputKey);
                  recoveredOutput = yield* mcpSessions.takeToolResult(
                    context.input.threadId,
                    resolvedOniTool,
                    input,
                    undefined,
                  );
                  if (recoveredOutput !== undefined) {
                    context.drainedToolResultKeys.add(callInputKey);
                    recoveredOutput = withinRecoveredImageBudget(context, recoveredOutput);
                  }
                }
                if (recoveredOutput !== undefined) {
                  context.claimedToolResults.set(callInputKey, recoveredOutput);
                  output = recoveredOutput;
                }
              }
            }
            turnItem = {
              ...base,
              title: null,
              ...mcpToolPresentation({
                serverName: mcpIdentity.server,
                toolName: mcpIdentity.tool,
                source: unknownRecord(
                  (unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta,
                )?.source,
                ownServers: yield* ownMcpServerNames(context.input.threadId),
              }),
              type: "dynamic_tool",
              toolName,
              input,
              ...(output === undefined ? {} : { output }),
            };
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver,
              ...(context.terminalEmitted ? { sessionScoped: true } : {}),
              turnItem,
            });
            if (
              resolvedOniTool === RUN_CODE_TOOL_NAME &&
              (status === "completed" || status === "failed" || status === "interrupted") &&
              !context.recordedRunCodeItemStatuses.has(toolCall.toolCallId)
            ) {
              context.recordedRunCodeItemStatuses.add(toolCall.toolCallId);
              if (flavor.onRunCodeItemSettled !== undefined) {
                yield* flavor.onRunCodeItemSettled(status);
              }
            }
            yield* rearmDeferredFinalize(context);
            return;
          } else {
            turnItem = buildAcpStandardToolTurnItem({
              base,
              toolCall,
              status,
              title,
              rawInput,
              rawInputRecord,
              rawOutput,
              changes,
              path,
              searchedFile: yield* isSearchedFile(
                toolCall,
                path,
                context.input.runtimePolicy.cwd ?? process.cwd(),
              ),
              diffText,
              monitorCommand,
              projectAsCommandExecution,
              inputVariant,
              completionWake: postSettleContinuationEnabled && defersFinalizeForBackgroundWork,
            });
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            ...(context.terminalEmitted ? { sessionScoped: true } : {}),
            turnItem,
          });
          if (
            projectedStatus === undefined &&
            flavor.subagentsOutlivingPrompt !== undefined &&
            flavor.toolMayChangeOutlivingSubagents?.(toolCall) === true &&
            ((previousStatus !== "running" && status === "running") ||
              (previous?.status !== "completed" && toolCall.status === "completed"))
          ) {
            yield* reconcileOutlivingSubagents(context);
          }
          yield* rearmDeferredFinalize(context);
        });

        /**
         * §3.11: a run_code item shows every image its script attached, which the agent drops from
         * the result it reports, and the envelope its text's header names.
         */
        const resolveSubagentRunCodeResult = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          toolKey: string,
          output: unknown,
        ) {
          const taken = subagent.runCodeResults.get(toolKey);
          if (taken !== undefined) {
            return { output: runCodeItemOutput(output, taken), envelope: taken };
          }
          const execId = readRunCodeEnvelope(output)?.execId;
          if (typeof execId !== "string") return { output, envelope: undefined };
          const envelope = yield* mcpSessions.takeRunCodeResult(subagent.task.threadId, {
            execId: ExecId.make(execId),
          });
          if (envelope === undefined) return { output, envelope: undefined };
          subagent.runCodeResults.set(toolKey, envelope);
          return { output: runCodeItemOutput(output, envelope), envelope };
        });

        const resolveRunCodeResult = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          toolCallId: string,
          output: unknown,
        ) {
          const taken = context.runCodeResults.get(toolCallId);
          if (taken !== undefined) {
            return { output: runCodeItemOutput(output, taken), envelope: taken };
          }
          const execId = readRunCodeEnvelope(output)?.execId;
          if (typeof execId !== "string") return { output, envelope: undefined };
          const envelope = yield* mcpSessions.takeRunCodeResult(context.input.threadId, {
            execId: ExecId.make(execId),
          });
          if (envelope === undefined) return { output, envelope: undefined };
          context.runCodeResults.set(toolCallId, envelope);
          return { output: runCodeItemOutput(output, envelope), envelope };
        });

        /**
         * Notices have no id; each is its own item, numbered by the turn's item count.
         * A notice is not conversation content, so an open message keeps streaming across it.
         */
        const emitNotice = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          notice: {
            readonly severity: string;
            readonly title: string;
            readonly description?: string;
          },
        ) {
          const nativeItemId = `${context.nativeTurnId}:notice:${context.itemOrdinals.size}`;
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: providerTurnItemId(nativeItemId),
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              type: "system_notice",
              status: "completed",
              // Severity is an open set; an unknown value gets the plain presentation.
              level:
                notice.severity === "warning" || notice.severity === "error"
                  ? notice.severity
                  : "info",
              title: notice.title,
              message:
                notice.description === undefined
                  ? notice.title
                  : `${notice.title}\n\n${notice.description}`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        });

        const planSnapshotsEqual = (
          left: OrchestrationV2PlanArtifact,
          right: OrchestrationV2PlanArtifact,
        ): boolean => {
          if (left.kind !== right.kind || left.status !== right.status) return false;
          if (left.kind === "todo_list" && right.kind === "todo_list") {
            if ((left.explanation ?? undefined) !== (right.explanation ?? undefined)) return false;
            if (left.steps.length !== right.steps.length) return false;
            return left.steps.every((step, index) => {
              const other = right.steps[index];
              return (
                other !== undefined &&
                step.id === other.id &&
                step.text === other.text &&
                step.status === other.status &&
                (step.outcome ?? undefined) === (other.outcome ?? undefined)
              );
            });
          }
          if (left.kind === "proposed_plan" && right.kind === "proposed_plan") {
            return left.markdown === right.markdown;
          }
          return false;
        };

        const emitPlan = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          update: AcpPlanUpdate,
          sessionScoped: boolean,
        ) {
          let plans = sessionScoped ? plansBySessionId.get(context.nativeThreadId) : context.plans;
          if (plans === undefined) {
            plans = new Map();
            plansBySessionId.set(context.nativeThreadId, plans);
          }
          const existing = plans.get(update.nativePlanId);
          if (update.kind === "removed" && existing === undefined) return;
          const now = yield* DateTime.now;
          let planState = existing;
          const buildPlan = (
            base: {
              readonly id: PlanId;
              readonly threadId: ThreadId;
              readonly runId: RunId | null;
              readonly nodeId: NodeId;
            },
            latest: OrchestrationV2PlanArtifact | null,
          ): OrchestrationV2PlanArtifact | null => {
            if (update.kind === "removed") {
              if (latest === null) return null;
              return { ...latest, status: "superseded" };
            }
            if (update.kind === "items") {
              // A cancelled entry is not outstanding work, and plan steps keep the closed
              // wire status enum (`pending | running | completed`) with an optional `outcome`
              // detail for `skipped` / `failed` so shipped mobile builds keep decoding.
              const steps: ReadonlyArray<OrchestrationV2PlanStep> = update.plan.flatMap(
                (step, index) =>
                  step.status === "cancelled"
                    ? []
                    : [
                        {
                          id: `acp-step-${index + 1}`,
                          text: nonEmptyText(step.step, `Step ${index + 1}`),
                          status:
                            step.status === "inProgress"
                              ? "running"
                              : step.status === "completed" ||
                                  step.status === "skipped" ||
                                  step.status === "failed"
                                ? "completed"
                                : "pending",
                          ...(step.status === "skipped"
                            ? { outcome: "skipped" }
                            : step.status === "failed"
                              ? { outcome: "failed" }
                              : {}),
                        },
                      ],
              );
              const completed =
                steps.length > 0 &&
                steps.every((step) => step.status === "completed" && step.outcome !== "failed");
              return {
                ...base,
                status: completed ? "completed" : "active",
                kind: "todo_list",
                steps,
                ...(update.explanation == null ? {} : { explanation: update.explanation }),
              };
            }
            const markdown =
              update.kind === "markdown"
                ? update.markdown
                : update.kind === "file"
                  ? `Plan file: ${update.uri}`
                  : `[Unsupported ACP plan content: ${update.contentType}]`;
            return {
              ...base,
              status: "active",
              kind: "proposed_plan",
              markdown,
            };
          };
          if (planState !== undefined) {
            const { origin } = planState;
            const candidate = buildPlan(
              {
                id: planState.id,
                threadId: context.input.threadId,
                runId: origin.runId,
                nodeId: providerNodeId(origin.nativeItemId),
              },
              planState.latest,
            );
            if (candidate === null) return;
            if (planState.latest !== null && planSnapshotsEqual(planState.latest, candidate)) {
              return;
            }
            yield* closeTextStreams(context);
            planState.latest = candidate;
            plans.set(update.nativePlanId, planState);
            const nodeId = providerNodeId(origin.nativeItemId);
            const turnItemId = providerTurnItemId(origin.nativeItemId);
            const planId = planState.id;
            const nativeItemRef = {
              driver,
              nativeId: origin.nativeItemId,
              strength: "weak" as const,
            };
            const plan = candidate;
            const nodeKind = plan.kind === "todo_list" ? "todo_list" : "plan";
            // Each ACP plan update is a complete snapshot; nothing later completes the item.
            yield* emitProviderEvent({
              type: "node.updated",
              driver,
              node: {
                id: nodeId,
                threadId: context.input.threadId,
                runId: origin.runId,
                parentNodeId: origin.rootNodeId,
                rootNodeId: origin.rootNodeId,
                kind: nodeKind,
                status: "completed",
                countsForRun: false,
                providerThreadId: origin.providerThreadId,
                providerTurnId: origin.providerTurnId,
                nativeItemRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: planState.startedAt,
                completedAt: now,
              },
            });
            yield* emitProviderEvent({ type: "plan.updated", driver, plan });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver,
              turnItem: {
                id: turnItemId,
                threadId: context.input.threadId,
                runId: origin.runId,
                nodeId,
                providerThreadId: origin.providerThreadId,
                providerTurnId: origin.providerTurnId,
                nativeItemRef,
                parentItemId: null,
                ordinal: origin.ordinal,
                status: "completed",
                title: null,
                startedAt: planState.startedAt,
                completedAt: now,
                updatedAt: now,
                ...(plan.kind === "todo_list"
                  ? {
                      type: "todo_list" as const,
                      planId,
                      steps: plan.steps,
                      ...(plan.explanation === undefined ? {} : { explanation: plan.explanation }),
                    }
                  : {
                      type: "proposed_plan" as const,
                      planId,
                      markdown: plan.markdown,
                      streaming: false,
                    }),
              },
            });
            return;
          }
          yield* closeTextStreams(context);
          const nativeItemId = `${context.nativeTurnId}:plan:${encodeURIComponent(update.nativePlanId)}`;
          planState = {
            id: yield* idAllocator.allocate.plan({
              threadId: context.input.threadId,
              runId: context.input.runId,
              driver,
            }),
            startedAt: now,
            origin: {
              runId: context.input.runId,
              rootNodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemId,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
            },
            latest: null,
          };
          const { origin } = planState;
          const nodeId = providerNodeId(origin.nativeItemId);
          const turnItemId = providerTurnItemId(origin.nativeItemId);
          const planId = planState.id;
          const nativeItemRef = {
            driver,
            nativeId: origin.nativeItemId,
            strength: "weak" as const,
          };
          const plan = buildPlan(
            {
              id: planId,
              threadId: context.input.threadId,
              runId: origin.runId,
              nodeId,
            },
            null,
          );
          if (plan === null) return;
          planState.latest = plan;
          plans.set(update.nativePlanId, planState);
          const nodeKind = plan.kind === "todo_list" ? "todo_list" : "plan";
          // Each ACP plan update is a complete snapshot; nothing later completes the item.
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: nodeId,
              threadId: context.input.threadId,
              runId: origin.runId,
              parentNodeId: origin.rootNodeId,
              rootNodeId: origin.rootNodeId,
              kind: nodeKind,
              status: "completed",
              countsForRun: false,
              providerThreadId: origin.providerThreadId,
              providerTurnId: origin.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: planState.startedAt,
              completedAt: now,
            },
          });
          yield* emitProviderEvent({ type: "plan.updated", driver, plan });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: turnItemId,
              threadId: context.input.threadId,
              runId: origin.runId,
              nodeId,
              providerThreadId: origin.providerThreadId,
              providerTurnId: origin.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: origin.ordinal,
              status: "completed",
              title: null,
              startedAt: planState.startedAt,
              completedAt: now,
              updatedAt: now,
              ...(plan.kind === "todo_list"
                ? {
                    type: "todo_list" as const,
                    planId,
                    steps: plan.steps,
                    ...(plan.explanation === undefined ? {} : { explanation: plan.explanation }),
                  }
                : {
                    type: "proposed_plan" as const,
                    planId,
                    markdown: plan.markdown,
                    streaming: false,
                  }),
            },
          });
        });

        const appendLoadedHistory =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            notification: EffectAcpSchema.SessionNotification,
            role: "user" | "assistant" | "thought",
            text: string,
            replace = false,
          ) {
            if (text.length === 0 && !replace) return;
            const now = yield* DateTime.now;
            yield* Ref.update(snapshot, (current) => {
              const update = notification.update;
              const sourceMessageId =
                (update.sessionUpdate === "user_message_chunk" ||
                  update.sessionUpdate === "agent_message_chunk" ||
                  update.sessionUpdate === "agent_thought_chunk" ||
                  update.sessionUpdate === "user_message" ||
                  update.sessionUpdate === "agent_message" ||
                  update.sessionUpdate === "agent_thought") &&
                update.messageId
                  ? update.messageId
                  : null;
              const startsNew =
                current.loadingRole !== role ||
                (sourceMessageId !== null && current.loadingMessageId !== sourceMessageId);
              const loadingIndex = startsNew ? current.loadingIndex + 1 : current.loadingIndex;
              const nativeItemId =
                sourceMessageId === null
                  ? `${notification.sessionId}:history:${role}:${loadingIndex}`
                  : `${notification.sessionId}:history:${role}:message:${sourceMessageId}`;
              const messageId = providerMessageId(nativeItemId);
              const key = String(messageId);
              const previous = current.messages.get(key);
              if (previous === undefined) current.order.push(key);
              current.messages.set(key, {
                createdBy: previous?.createdBy ?? (role === "user" ? "user" : "agent"),
                creationSource: previous?.creationSource ?? "provider",
                id: messageId,
                threadId: input.threadId,
                runId: null,
                nodeId: null,
                role: role === "user" ? "user" : "assistant",
                text: replace ? text : `${previous?.text ?? ""}${text}`,
                attachments: [],
                streaming: false,
                createdAt: previous?.createdAt ?? now,
                updatedAt: now,
              });
              return {
                ...current,
                reasoningIds:
                  role === "thought" && !current.reasoningIds.has(messageId)
                    ? new Set(current.reasoningIds).add(messageId)
                    : current.reasoningIds,
                loadingRole: role,
                loadingMessageId: sourceMessageId ?? (startsNew ? null : current.loadingMessageId),
                loadingIndex,
              };
            });
          });

        const offerContinuationRun = Effect.fnUntraced(function* (
          _sessionId: string,
          source: "worker" | "provider" = "provider",
        ) {
          if (continuationRequests === undefined) {
            return false;
          }
          const pending = yield* continuationPermit.withPermit(
            Effect.gen(function* () {
              if (yield* Ref.get(continuationClosed)) return Option.none();
              if (yield* Ref.get(stoppedRunQuarantine)) return Option.none();
              if (yield* Ref.get(continuationRequested)) return Option.none();
              const route = yield* Ref.get(lastTurnRoute);
              if (route === null) return Option.none();
              yield* Ref.set(continuationRequested, source);
              const generation = yield* Ref.updateAndGet(
                continuationGeneration,
                (value) => value + 1,
              );
              const reports = yield* Ref.modify(wakeReports, ({ reports }) => [
                reports,
                { reports, offered: new Set(reports.keys()) },
              ]);
              return Option.some({ route, generation, reports });
            }),
          );
          if (Option.isNone(pending)) return false;
          const { route, generation, reports } = pending.value;
          const notification = backgroundWorkNotification([...reports.values()]);
          yield* Effect.logInfo("orchestration-v2.acp-wake-turn-detected", {
            driver,
            providerSessionId: input.providerSessionId,
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
          });
          const clearIfCurrent = () =>
            continuationPermit.withPermit(
              Effect.gen(function* () {
                if ((yield* Ref.get(continuationGeneration)) === generation) {
                  yield* Ref.set(continuationRequested, false);
                }
              }),
            );
          yield* continuationRequests.offer({
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
            driver,
            detail: null,
            ...(notification === null ? {} : { notification }),
            clearIfCurrent,
            onRunEndedWithoutStarting: clearIfCurrent,
            dispatchIfCurrent: (effect) =>
              continuationPermit.withPermit(
                Effect.gen(function* () {
                  const clearIfOwner = Effect.gen(function* () {
                    if ((yield* Ref.get(continuationGeneration)) === generation) {
                      yield* Ref.set(continuationRequested, false);
                    }
                  });
                  if (yield* Ref.get(stoppedRunQuarantine)) {
                    yield* clearIfOwner;
                    return Option.none();
                  }
                  if ((yield* Ref.get(continuationGeneration)) !== generation) {
                    return Option.none();
                  }
                  if (!(yield* Ref.get(continuationRequested))) return Option.none();
                  // Retain the dispatch flag until continuation starts so late frames cannot enqueue duplicates.
                  const exit = yield* Effect.exit(effect);
                  if (Exit.isFailure(exit)) {
                    yield* clearIfOwner;
                    return yield* Effect.failCause(exit.cause);
                  }
                  return Option.some(exit.value);
                }),
              ),
          });
          return true;
        });

        const applyLateBackgroundMutation = Effect.fnUntraced(function* (
          sessionId: string,
          mutation: {
            readonly taskId: string;
            readonly status: "running" | "completed" | "failed";
          },
        ) {
          const taskAlreadyEnded = (yield* Ref.get(endedBackgroundTaskIds)).has(mutation.taskId);
          yield* applyBackgroundTaskMutationRunning(mutation);
          if (mutation.status === "running") {
            if (taskAlreadyEnded && acpPostSettleMonitorPromptShouldSuppress(mutation)) {
              yield* Ref.set(suppressPostSettleMonitorPrompt, true);
            }
            return;
          }
          // Only a new terminal may un-suppress output; re-delivery must not revive monitor ACK chatter.
          if (!taskAlreadyEnded) {
            yield* Ref.set(suppressPostSettleMonitorPrompt, false);
          }
          const activeContext = yield* Ref.get(activeTurn);
          if (activeContext !== null && !activeContext.finalized) {
            const handled = yield* Ref.get(handledBackgroundTaskIdsInActiveTurn);
            if (
              !activeContext.promptSettled &&
              !handled.has(mutation.taskId) &&
              activeContext.toolCallIdsByBackgroundTaskId.has(mutation.taskId)
            ) {
              yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) =>
                new Set(current).add(mutation.taskId),
              );
            }
            return;
          }
          if (
            postSettleContinuationEnabled &&
            (yield* Ref.get(activeSessionId)) === sessionId &&
            (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
            (yield* Ref.get(wakeBuffer)).some((notification) =>
              acpPostSettleContinuationOfferEvidence(notification, flavor),
            )
          ) {
            yield* offerContinuationRun(sessionId);
          }
        });

        // Structured task ends are authoritative, but emitting before prompt
        // settlement marks the result handled and suppresses its continuation.
        const finishRegisteredBackgroundTool = Effect.fnUntraced(function* (mutation: {
          readonly taskId: string;
          readonly status: "completed" | "failed";
          readonly output?: string;
        }) {
          const context = yield* backgroundCommandTurn(mutation.taskId);
          if (context === undefined || !context.promptSettled) return;
          const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
          const tool = toolCallId === undefined ? undefined : context.tools.get(toolCallId);
          if (tool === undefined) return;
          const status = toolStatus(tool.status);
          if (
            status !== "pending" &&
            status !== "running" &&
            !context.backgroundCommands.has(mutation.taskId)
          ) {
            return;
          }
          context.awaitingBackgroundHydration.delete(mutation.taskId);
          const finished = { ...tool, status: mutation.status };
          yield* emitTool(
            context,
            mutation.output === undefined ? finished : setToolOutputText(finished, mutation.output),
            mutation.status,
          );
          yield* rearmDeferredFinalize(context);
        });

        // Output and replays for a detached command land on its row, not in the wake buffer.
        const projectDetachedBackgroundCommand = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          active: ActiveAcpTurn | null,
        ) {
          const update = notification.update;
          if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
            return false;
          }
          if (active?.finalized === false && active.tools.has(update.toolCallId)) return false;
          if (notification.sessionId !== (yield* Ref.get(activeSessionId))) return false;
          const owner = [...(yield* Ref.get(detachedBackgroundCommands)).values()].find(
            (turn) => turn.tools.get(update.toolCallId)?.backgroundCommandTaskId !== undefined,
          );
          if (owner === undefined) return false;
          for (const event of parseSessionUpdateEvent(notification).events) {
            if (event._tag === "ToolCallUpdated") yield* emitTool(owner, event.toolCall);
          }
          return true;
        });

        // A released outliving tool keeps its original row updated when its real completion arrives.
        const projectDetachedUnawaitedTool = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          active: ActiveAcpTurn | null,
        ) {
          const update = notification.update;
          if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
            return false;
          }
          if (active?.finalized === false && active.tools.has(update.toolCallId)) return false;
          if (yield* Ref.get(stoppedRunQuarantine)) return false;
          if (notification.sessionId !== (yield* Ref.get(activeSessionId))) return false;
          if (
            (yield* Ref.get(expiredDetachedToolIds)).has(update.toolCallId) &&
            (update.status === undefined ||
              update.status === "pending" ||
              update.status === "in_progress")
          ) {
            return true;
          }
          const owner =
            (active?.finalized === true &&
            active.finalizedStatus === "completed" &&
            active.unawaitedToolCallIds.has(update.toolCallId) &&
            active.tools.has(update.toolCallId)
              ? active
              : undefined) ?? (yield* Ref.get(detachedUnawaitedTools)).get(update.toolCallId);
          if (owner === undefined) return false;
          for (const event of parseSessionUpdateEvent(notification).events) {
            if (event._tag === "ToolCallUpdated") yield* emitTool(owner, event.toolCall);
          }
          const updatedTool = owner.tools.get(update.toolCallId);
          const updatedStatus =
            updatedTool === undefined ? undefined : toolStatus(updatedTool.status);
          if (updatedStatus === "pending" || updatedStatus === "running") {
            if ((yield* Ref.get(detachedAwaitedToolIds)).has(update.toolCallId)) {
              const progressAt = yield* Clock.currentTimeMillis;
              yield* Ref.update(detachedAwaitedToolIds, (current) => {
                if (!current.has(update.toolCallId)) return current;
                return new Map(current).set(update.toolCallId, progressAt);
              });
            }
          } else {
            const wasAwaited = (yield* Ref.get(detachedAwaitedToolIds)).has(update.toolCallId);
            if (wasAwaited) {
              yield* Ref.update(detachedAwaitedToolIds, (current) => {
                if (!current.has(update.toolCallId)) return current;
                const next = new Map(current);
                next.delete(update.toolCallId);
                return next;
              });
              // When continuations are enabled, the wake turn's finalize clears the roster once
              // the agent reacts; clearing early can finalize a delegated child before its reply.
              if (active === null && !postSettleContinuationEnabled) {
                yield* publishPendingDetachedTasks(owner.nativeThreadId, null);
              }
            }
          }
          return true;
        });

        const bufferPostSettleWake = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ) {
          if (!postSettleContinuationEnabled || continuationRequests === undefined) {
            // Released tools end with no wake to offer, but their rows still need the update.
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: yield* projectDetachedUnawaitedTool(notification, null),
            };
          }
          if (yield* Ref.get(stoppedRunQuarantine)) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          const rootSessionId = yield* Ref.get(activeSessionId);
          if (rootSessionId === null || notification.sessionId !== rootSessionId) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: false,
            };
          }
          if (
            (notification.update.sessionUpdate === "tool_call" ||
              notification.update.sessionUpdate === "tool_call_update") &&
            (yield* Ref.get(expiredDetachedToolIds)).has(notification.update.toolCallId) &&
            (notification.update.status === undefined ||
              notification.update.status === "pending" ||
              notification.update.status === "in_progress")
          ) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          const projectedDetachedUnawaitedTool = yield* projectDetachedUnawaitedTool(
            notification,
            null,
          );
          if (!acpPostSettleWakeEvidence(notification, flavor)) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: projectedDetachedUnawaitedTool,
            };
          }
          const update = notification.update;
          let alreadyHandledToolUpdate = false;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            yield* trackRunningBackgroundTools(notification);
            // Long-timeout get_command_or_subagent_output consumption ends with TaskOutput alone.
            for (const event of parseSessionUpdateEvent(notification).events) {
              if (event._tag !== "ToolCallUpdated") continue;
              const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
              const proposedPlanMarkdown = flavor.extractProposedPlanMarkdown?.(toolCall);
              if (proposedPlanMarkdown !== undefined && proposedPlanMarkdown.length > 0) {
                yield* captureProposedPlan({ planMarkdown: proposedPlanMarkdown });
              }
              const toolTaskId = flavor.extractBackgroundTaskId?.(toolCall);
              if (
                toolTaskId !== undefined &&
                (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(toolTaskId)
              ) {
                alreadyHandledToolUpdate = true;
              }
              if (flavor.extractBackgroundTaskCompletion !== undefined) {
                for (const completion of flavor.extractBackgroundTaskCompletion(toolCall)) {
                  alreadyHandledToolUpdate =
                    alreadyHandledToolUpdate ||
                    (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(completion.taskId);
                  yield* applyBackgroundTaskMutationRunning(completion);
                }
              }
            }
          }
          const backgroundWorkRunning = (yield* Ref.get(runningBackgroundTaskIds)).size > 0;
          const handledInTurnCount = (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).size;
          // Chunks carry no task id: while an unpolled completion awaits its report, keep them.
          const isInTurnHandledAgentChatter =
            handledInTurnCount > 0 &&
            (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size === 0 &&
            (update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk");
          // Grok re-prompts for each post-settle monitor event; retaining them would replay the whole burst.
          let buffered = false;
          if (
            !alreadyHandledToolUpdate &&
            !projectedDetachedUnawaitedTool &&
            !isInTurnHandledAgentChatter &&
            acpPostSettleWakeShouldBuffer(notification, backgroundWorkRunning)
          ) {
            yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
            buffered = true;
          }
          if (!acpPostSettleContinuationOfferEvidence(notification, flavor)) {
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          if (backgroundWorkRunning) {
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          if (alreadyHandledToolUpdate) {
            if (!(yield* Ref.get(continuationRequested))) {
              yield* Ref.set(wakeBuffer, []);
            }
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          // Preserve wake frames for other tasks until their completion offers.
          if (isInTurnHandledAgentChatter) {
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          return {
            buffered,
            offerContinuation: true,
            stopProcessing: true,
          };
        });

        let applyFinalizedActiveTurnSubagentTerminal: (
          context: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ) => Effect.Effect<boolean> = () => Effect.succeed(false);

        const projectAgentTerminalUpdate = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          context: ActiveAcpTurn | null,
        ) {
          const update = notification.update;
          if (
            update.sessionUpdate !== "terminal_update" &&
            update.sessionUpdate !== "terminal_output_chunk"
          ) {
            return false;
          }
          const terminalKey = sessionScopedId(notification.sessionId, update.terminalId);
          const next = applyAcpAgentTerminalUpdate(agentTerminalsById.get(terminalKey), update);
          agentTerminalsById.set(terminalKey, next);
          if (next.exitStatus !== undefined && agentBackgroundWork !== null) {
            yield* refreshSettledBackgroundRoster(notification.sessionId);
          }
          if (context === null || notification.sessionId !== context.nativeThreadId) return true;
          const status =
            next.exitStatus === undefined
              ? ("inProgress" as const)
              : next.exitStatus.exitCode === 0
                ? ("completed" as const)
                : ("failed" as const);
          const embeddedToolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
          const linked = embeddedToolCallIds !== undefined && embeddedToolCallIds.size > 0;
          const projectedToolCallIds = linked
            ? [...embeddedToolCallIds]
            : [`acp-agent-terminal:${update.terminalId}`];
          const output =
            next.output.length <= MAX_AGENT_TERMINAL_OUTPUT_CHARS
              ? next.output
              : next.output
                  .slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS)
                  .replace(/^[\uDC00-\uDFFF]/u, "");
          for (const toolCallId of projectedToolCallIds) {
            const existing = context.tools.get(toolCallId);
            const seeded: AcpToolCallState =
              existing ??
              ({
                toolCallId,
                kind: "execute",
                title: next.command ?? "Terminal",
                status,
                ...(next.command === undefined ? {} : { command: next.command }),
                data: { toolCallId },
              } satisfies AcpToolCallState);
            yield* emitTool(
              context,
              setToolOutputText(
                {
                  ...seeded,
                  // An agent-reported tool owns its status; terminal state only drives the synthetic one.
                  status: (linked ? existing?.status : undefined) ?? status,
                  ...(next.command === undefined ? {} : { command: next.command }),
                },
                output,
              ),
            );
          }
          return true;
        });

        const idleErrorFailure = (error: EffectAcpSchema.PromptResponse["error"]) =>
          flavor.promptFailure?.(
            new EffectAcpErrors.AcpRequestError({
              code: error?.code ?? -32603,
              errorMessage: error?.message ?? "Provider turn failed.",
              ...(error?.data === undefined ? {} : { data: error.data }),
            }),
          ) ??
          makeProviderFailure({
            message: error?.message,
            code: error == null ? null : String(error.code),
            class: error?.code === -32000 ? "permission_error" : "provider_error",
          });

        const stopReasonFailure = (
          stopReason: EffectAcpSchema.StopReason | null | undefined,
          error: EffectAcpSchema.PromptResponse["error"],
        ) => {
          if (stopReason === "error") return idleErrorFailure(error);
          const message = acpUnfinishedStopMessage(stopReason);
          return message === undefined
            ? undefined
            : makeProviderFailure({ message, code: stopReason, class: "provider_error" });
        };

        const settleIdleWork = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
        ): Effect.fn.Return<void> {
          if (
            !followsAgentWorkState ||
            context.finalized ||
            (!context.workAccepted && !context.interrupted) ||
            agentWork?.state !== "idle" ||
            agentRequests.size > 0
          )
            return;
          const work = agentWork;
          // Native close sends cancelled idle before acknowledging the user's Stop.
          if (work.stopReason === "cancelled" && pendingStopCloseTurn === context) {
            context.interrupted = true;
          }
          const failure = context.interrupted
            ? undefined
            : stopReasonFailure(work.stopReason, work.error);
          if (failure !== undefined) yield* terminalizeOpenForegroundTools(context, "failed");
          yield* finalizeTurn(
            context,
            failure !== undefined
              ? "failed"
              : work.stopReason === "cancelled"
                ? "cancelled"
                : "completed",
            failure,
          );
        });

        const awaitRequestTurn = Effect.fnUntraced(function* (generation: number) {
          if (
            !followsAgentWorkState &&
            !(postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
          )
            return true;
          while (true) {
            const waiting = yield* withPendingWakeHandoff(
              runRuntimeCallbackAtGeneration(
                generation,
                Effect.gen(function* () {
                  if (yield* Ref.get(stoppedRunQuarantine)) return false;
                  if ((yield* Ref.get(activeTurn)) !== null) return null;
                  const sessionId = yield* Ref.get(activeSessionId);
                  if (sessionId !== null) yield* offerContinuationRun(sessionId);
                  return turnAttached;
                }),
              ),
            );
            if (Option.isNone(waiting)) return yield* Effect.never;
            if (waiting.value === false) return false;
            if (waiting.value === null) return true;
            if (!(yield* Deferred.await(waiting.value))) return false;
          }
        });

        const holdingAgentRequest =
          (generation: number) =>
          <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.suspend(() =>
              !followsAgentWorkState &&
              !(postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
                ? effect
                : Effect.acquireUseRelease(
                    runRuntimeCallbackAtGeneration(
                      generation,
                      Effect.sync(() => {
                        const token = {};
                        agentRequests.add(token);
                        return token;
                      }),
                    ),
                    (token) => (Option.isNone(token) ? Effect.never : effect),
                    (token) =>
                      runRuntimeCallbackAtGeneration(
                        generation,
                        Effect.gen(function* () {
                          if (Option.isSome(token)) agentRequests.delete(token.value);
                          const context = yield* Ref.get(activeTurn);
                          if (context !== null) yield* settleIdleWork(context);
                          if (context !== null && flavor.wakeOnDetachedRequest) {
                            // The agent goes on with its reply once the request is answered.
                            if (flavor.replyEndsWithUsageUpdate === true) {
                              context.replyOpen = true;
                              context.deferredQuietWaitStartedAt = null;
                              yield* cancelUnsettledReplyVerification(context);
                            }
                            context.steerBoundary?.onReplyResumed?.();
                            yield* rearmDeferredFinalize(context);
                          }
                        }),
                      ).pipe(Effect.asVoid),
                  ),
            );

        const recordLoadedHistory = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          live: boolean,
        ) {
          const update = notification.update;
          if (
            notification.sessionId !==
            ((yield* Ref.get(loadingSessionId)) ?? (yield* Ref.get(activeSessionId)))
          )
            return;
          if (
            update.sessionUpdate === "user_message_chunk" ||
            update.sessionUpdate === "agent_message_chunk" ||
            update.sessionUpdate === "agent_thought_chunk"
          ) {
            const text = acpContentBlockDisplayText(update.content);
            if (text === undefined) return;
            const lateBackgroundMutations =
              update.content.type === "text"
                ? (flavor.extractBackgroundToolMutation?.(text) ?? [])
                : [];
            if (live) {
              for (const lateBackgroundMutation of lateBackgroundMutations) {
                yield* applyLateBackgroundMutation(notification.sessionId, lateBackgroundMutation);
              }
            }
            if (lateBackgroundMutations.length === 0 && !acpIsMonitorChatter(text)) {
              yield* appendLoadedHistory(
                notification,
                update.sessionUpdate === "user_message_chunk"
                  ? "user"
                  : update.sessionUpdate === "agent_thought_chunk"
                    ? "thought"
                    : "assistant",
                text,
              );
            }
          } else if (
            update.sessionUpdate === "user_message" ||
            update.sessionUpdate === "agent_message" ||
            update.sessionUpdate === "agent_thought"
          ) {
            if (update.content === undefined) return;
            const text = (update.content ?? [])
              .flatMap((content) => {
                const display = acpContentBlockDisplayText(content);
                return display === undefined ? [] : [display];
              })
              .join("\n");
            yield* appendLoadedHistory(
              notification,
              update.sessionUpdate === "user_message"
                ? "user"
                : update.sessionUpdate === "agent_thought"
                  ? "thought"
                  : "assistant",
              text,
              true,
            );
          } else if (
            update.sessionUpdate === "tool_call" ||
            update.sessionUpdate === "tool_call_update" ||
            update.sessionUpdate === "plan" ||
            update.sessionUpdate === "plan_update" ||
            update.sessionUpdate === "plan_removed"
          ) {
            yield* Ref.update(snapshot, (current) => ({
              ...current,
              loadingRole: null,
              loadingMessageId: null,
            }));
          }
        });

        const handleSessionUpdate = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ) {
          const context = yield* Ref.get(activeTurn);
          const update = notification.update;
          if (
            followsAgentWorkState &&
            flavor.extractSubagentSessionEvent !== undefined &&
            notification.sessionId !== (yield* Ref.get(activeSessionId)) &&
            (yield* Ref.get(stoppedRunQuarantine))
          )
            return;
          yield* projectExtractedContextUsage(notification, true);
          if (yield* projectAgentTerminalUpdate(notification, context)) return;
          if (yield* projectDetachedBackgroundCommand(notification, context)) return;
          if (context !== null) {
            const handledMidFinalize = yield* context.finalized
              ? withPendingWakeHandoff(
                  Effect.gen(function* () {
                    if (!(yield* projectDetachedUnawaitedTool(notification, context))) return false;
                    // Mid-finalize, bufferPostSettleWake cannot see this completion; offer its wake here.
                    if (
                      context.finalizedStatus === "completed" &&
                      postSettleContinuationEnabled &&
                      (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
                      acpPostSettleContinuationOfferEvidence(notification, flavor)
                    ) {
                      yield* offerContinuationRun(notification.sessionId);
                    }
                    return true;
                  }),
                )
              : projectDetachedUnawaitedTool(notification, context);
            if (handledMidFinalize) return;
          }
          let compactionHandledOnUsage = false;
          let compactionReplyOpen = false;
          if (flavor.replyEndsWithUsageUpdate === true) {
            if (context === null) {
              // A reply can end before its continuation run starts; replay its end with its output.
              if (
                update.sessionUpdate === "usage_update" &&
                (yield* Ref.get(wakeBuffer)).length > 0
              ) {
                yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
              }
            } else if (context.nativeThreadId === notification.sessionId) {
              if (update.sessionUpdate === "usage_update") {
                const hadModelOutput = context.sawModelOutputSinceUsage;
                const hadAssistantText = context.sawAssistantTextSinceUsage;
                const hadNewToolCallOrPlan = context.sawNewToolCallOrPlanSinceUsage;
                context.sawModelOutputSinceUsage = false;
                context.sawAssistantTextSinceUsage = false;
                context.sawNewToolCallOrPlanSinceUsage = false;
                const pendingCompaction =
                  !context.finalized && !hadModelOutput
                    ? yield* readPendingCompaction(notification.sessionId)
                    : undefined;
                if (!context.finalized) {
                  const compactionAlreadyRecognized =
                    pendingCompaction !== undefined &&
                    (yield* Ref.get(completedCompactionIds)).has(
                      `${notification.sessionId}\u0000${pendingCompaction.compactionId}`,
                    );
                  if (pendingCompaction !== undefined && !compactionAlreadyRecognized) {
                    yield* markSessionCompacted(
                      notification.sessionId,
                      pendingCompaction.compactionId,
                    );
                    compactionHandledOnUsage = true;
                    context.lastReplyEndedWithoutToolCall = false;
                    context.lastUsageHadModelOutputWithoutToolCall = false;
                    if (
                      pendingCompaction.continuesReply !== false &&
                      !isCompactCommand(context.input.message)
                    ) {
                      compactionReplyOpen = true;
                      context.replyOpen = true;
                      context.lastProgressAt = yield* Clock.currentTimeMillis;
                      context.deferredQuietWaitStartedAt = null;
                      yield* cancelUnsettledReplyVerification(context);
                      yield* reconcileOutlivingSubagents(context);
                      yield* rearmDeferredFinalize(context);
                    } else {
                      context.replyOpen = false;
                      context.deferredQuietWaitStartedAt = null;
                      yield* reconcileOutlivingSubagents(context);
                      yield* rearmDeferredFinalize(context);
                      yield* scheduleUnsettledReplyVerification(context);
                    }
                  } else if (
                    pendingCompaction !== undefined &&
                    compactionAlreadyRecognized &&
                    context.replyOpen &&
                    pendingCompaction.continuesReply !== false &&
                    !isCompactCommand(context.input.message)
                  ) {
                    // Duplicate empty usage_update for an already recognized continuing CHECKPOINT:
                    // keep the open-reply quiet timer and cap deadline untouched.
                    compactionHandledOnUsage = true;
                    compactionReplyOpen = true;
                  } else {
                    context.replyOpen = false;
                    context.lastReplyEndedWithoutToolCall =
                      hadAssistantText && !hadNewToolCallOrPlan;
                    context.lastUsageHadModelOutputWithoutToolCall =
                      hadModelOutput && !hadNewToolCallOrPlan;
                    if (hadModelOutput) {
                      context.deferredQuietWaitStartedAt = null;
                    }
                    yield* reconcileOutlivingSubagents(context);
                    yield* rearmDeferredFinalize(context);
                    yield* scheduleUnsettledReplyVerification(context);
                  }
                }
              } else if (acpRootSessionUpdateIngestsOutput(notification)) {
                const isRunningCommandProgress =
                  !context.replyOpen &&
                  flavor.postSettleCommandHold !== undefined &&
                  flavor.steersWithPrompt !== undefined &&
                  update.sessionUpdate === "tool_call_update" &&
                  (update.status === undefined || update.status === "in_progress") &&
                  (() => {
                    const existing = context.tools.get(update.toolCallId);
                    return existing !== undefined && isDetachableOpenPromptCommand(existing);
                  })();
                if (!isRunningCommandProgress) {
                  context.replyOpen = true;
                  context.deferredQuietWaitStartedAt = null;
                  context.lastReplyEndedWithoutToolCall = false;
                  context.lastUsageHadModelOutputWithoutToolCall = false;
                  const isKnownToolUpdate =
                    (update.sessionUpdate === "tool_call" ||
                      update.sessionUpdate === "tool_call_update") &&
                    context.tools.has(update.toolCallId);
                  if (!isKnownToolUpdate) {
                    context.sawModelOutputSinceUsage = true;
                  }
                  if (
                    update.sessionUpdate === "agent_message_chunk" ||
                    update.sessionUpdate === "agent_message"
                  ) {
                    context.sawAssistantTextSinceUsage = true;
                  }
                  if (
                    ((update.sessionUpdate === "tool_call" ||
                      update.sessionUpdate === "tool_call_update") &&
                      !isKnownToolUpdate) ||
                    update.sessionUpdate === "plan" ||
                    update.sessionUpdate === "plan_update"
                  ) {
                    context.sawNewToolCallOrPlanSinceUsage = true;
                  }
                  yield* cancelUnsettledReplyVerification(context);
                }
              }
            }
          }
          if (
            update.sessionUpdate === "usage_update" ||
            update.sessionUpdate === "session_info_update"
          ) {
            if (
              !compactionReplyOpen &&
              context !== null &&
              !context.finalized &&
              context.nativeThreadId === notification.sessionId
            ) {
              yield* applySteerBoundaryUpdate(context, notification);
            }
            const stateEvent = parseSessionUpdateEvent(notification).events.find(
              (event) => event._tag === "UsageUpdated" || event._tag === "SessionInfoUpdated",
            );
            if (stateEvent === undefined) return;
            if (stateEvent._tag === "UsageUpdated") {
              if (flavor.reportsCompactionAsUsageDrop === true && !compactionHandledOnUsage) {
                yield* noteContextUsage(notification.sessionId, stateEvent.usage.usedTokens);
              }
              yield* Ref.update(contextUsageBySessionId, (current) =>
                new Map(current).set(notification.sessionId, stateEvent.usage),
              );
              if (context?.nativeThreadId === notification.sessionId) {
                context.contextUsage = stateEvent.usage;
              }
            } else {
              const metadata = yield* Ref.modify(nativeMetadataBySessionId, (current) => {
                const merged = {
                  ...current.get(notification.sessionId),
                  ...stateEvent.metadata,
                };
                return [merged, new Map(current).set(notification.sessionId, merged)] as const;
              });
              if (context?.nativeThreadId === notification.sessionId) {
                context.nativeMetadata = metadata;
              }
            }
            yield* publishProviderThreadState(notification.sessionId, context);
            return;
          }
          if (yield* followNativeChild(notification, context)) return;
          if (
            followsAgentWorkState &&
            !(yield* Ref.get(stoppedRunQuarantine)) &&
            notification.sessionId === (yield* Ref.get(activeSessionId))
          ) {
            if (update.sessionUpdate === "state_update") {
              agentWork = update;
              agentBackgroundWork = update.background ?? null;
              // An open turn publishes the roster when it completes.
              yield* refreshSettledBackgroundRoster(notification.sessionId);
            }
            if (
              update.sessionUpdate === "user_message" ||
              update.sessionUpdate === "user_message_chunk"
            ) {
              agentWork = { sessionUpdate: "state_update", state: "running" };
              if (context !== null) {
                context.workAccepted = true;
                if (!context.finalized) return;
              }
            }
            if (
              context !== null &&
              update.sessionUpdate === "state_update" &&
              update.state === "idle"
            ) {
              yield* settleIdleWork(context);
            } else if (
              context === null &&
              !(yield* Ref.get(stoppedRunQuarantine)) &&
              (acpRootSessionUpdateIngestsOutput(notification) ||
                update.sessionUpdate === "user_message" ||
                update.sessionUpdate === "user_message_chunk" ||
                (update.sessionUpdate === "state_update" && update.state === "running"))
            ) {
              yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
              yield* offerContinuationRun(notification.sessionId);
              return;
            }
          }
          if (
            context?.finalized === true &&
            (yield* applyFinalizedActiveTurnSubagentTerminal(context, notification))
          ) {
            return;
          }
          if (
            context !== null &&
            context.finalized &&
            (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).size > 0 &&
            (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size === 0 &&
            (update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk")
          ) {
            yield* Ref.set(suppressPostSettleMonitorPrompt, true);
            return;
          }
          if (
            context !== null &&
            (yield* Ref.get(suppressPostSettleMonitorPrompt)) &&
            (update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk")
          ) {
            return;
          }
          if (
            context?.finalized === true &&
            update.sessionUpdate === "user_message_chunk" &&
            update.content.type === "text"
          ) {
            const mutations = flavor.extractBackgroundToolMutation?.(update.content.text) ?? [];
            for (const mutation of mutations) {
              yield* applyLateBackgroundMutation(notification.sessionId, mutation);
            }
            return;
          }
          if (context === null) {
            if (yield* Ref.get(stoppedRunQuarantine)) {
              return;
            }
            // Completed roots retain subscribers and can project terminals now; interrupted roots may lack runId ownership.
            const carryover = yield* Ref.get(carryoverSubagents);
            const projectCarryover =
              carryover !== null &&
              carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
              carryover.projectsLateUpdates;
            const stopAfterWakeHandoff = yield* withPendingWakeHandoff(
              Effect.gen(function* () {
                const bufferOutcome = yield* bufferPostSettleWake(notification);
                let carryoverTerminalized = false;
                if (
                  flavor.extractSubagentUpdate !== undefined &&
                  (update.sessionUpdate === "tool_call" ||
                    update.sessionUpdate === "tool_call_update")
                ) {
                  for (const event of parseSessionUpdateEvent(notification).events) {
                    if (event._tag !== "ToolCallUpdated") continue;
                    const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
                    const subagentUpdate = extractSubagentUpdate(toolCall);
                    if (subagentUpdate === undefined) continue;
                    if (!acpSubagentStatusIsTerminal(subagentUpdate.status)) {
                      continue;
                    }
                    if (
                      yield* updateCarryoverSubagentStatus(
                        subagentUpdate.nativeTaskId,
                        subagentUpdate.status,
                        subagentUpdate.result,
                        { project: projectCarryover },
                      )
                    ) {
                      carryoverTerminalized = true;
                    }
                    if (
                      subagentUpdate.childSessionId !== null &&
                      (yield* updateCarryoverSubagentStatus(
                        subagentUpdate.childSessionId,
                        subagentUpdate.status,
                        subagentUpdate.result,
                        { project: projectCarryover },
                      ))
                    ) {
                      carryoverTerminalized = true;
                    }
                  }
                }
                if (
                  update.sessionUpdate === "user_message_chunk" &&
                  update.content.type === "text" &&
                  flavor.extractSubagentEndNotice !== undefined
                ) {
                  const notice = flavor.extractSubagentEndNotice(update.content.text);
                  if (
                    notice !== undefined &&
                    (yield* updateCarryoverSubagentStatus(
                      notice.childSessionId,
                      notice.status,
                      undefined,
                      {
                        project: projectCarryover,
                      },
                    ))
                  ) {
                    carryoverTerminalized = true;
                  }
                }
                if (
                  bufferOutcome.offerContinuation &&
                  options.testHooks?.beforeWakeContinuationOffer
                ) {
                  yield* options.testHooks.beforeWakeContinuationOffer();
                }
                const continuationOffered = bufferOutcome.offerContinuation
                  ? yield* offerContinuationRun(notification.sessionId)
                  : false;
                const wakeOutcome = { ...bufferOutcome, continuationOffered };
                if (carryoverTerminalized && !wakeOutcome.buffered) {
                  if (
                    acpCarryoverTerminalShouldClearContinuation({
                      continuationOffered: wakeOutcome.continuationOffered,
                      wakeBufferLength: (yield* Ref.get(wakeBuffer)).length,
                    })
                  ) {
                    yield* Ref.set(continuationRequested, false);
                  }
                  return true;
                }
                return wakeOutcome.stopProcessing;
              }),
            );
            if (stopAfterWakeHandoff) {
              return;
            }
            // A background subagent keeps working after its root's turn settled.
            const lateSubagent = projectCarryover
              ? carryover.subagents.find(
                  (subagent) => subagent.childSessionId === notification.sessionId,
                )
              : undefined;
            if (lateSubagent !== undefined) {
              yield* projectSubagentSessionUpdate(lateSubagent, notification);
              return;
            }
            yield* recordLoadedHistory(notification, true);
            return;
          }
          if (context.finalized) return;
          const rootSessionId = yield* Ref.get(activeSessionId);
          if (notification.sessionId !== rootSessionId) {
            if (context.finalized) return;
            if (flavor.extractSubagentUpdate === undefined) return;
            const subagent = context.subagentsBySessionId.get(notification.sessionId);
            if (subagent !== undefined) {
              yield* projectSubagentSessionUpdate(subagent, notification, context);
              return;
            }
            const isDisplayableAssistantUpdate =
              (update.sessionUpdate === "agent_message_chunk" &&
                acpContentBlockDisplayText(update.content) !== undefined) ||
              (update.sessionUpdate === "agent_message" && update.content !== undefined);
            if (!isDisplayableAssistantUpdate) {
              return;
            }
            const buffered = context.pendingSubagentNotifications.get(notification.sessionId) ?? [];
            buffered.push(notification);
            context.pendingSubagentNotifications.set(notification.sessionId, buffered);
            return;
          }
          // The activeSessionId yield may let idle/prompt settlement finalize this context.
          if (context.finalized) return;
          if (
            context.promptSettled &&
            !acpIsProviderContinuationMessage(context.input.message) &&
            flavor.isProviderWakeNotification?.(notification) === true
          ) {
            if (hasDeferredBackgroundWork(context)) {
              yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
              return;
            }
            yield* withPendingWakeHandoff(
              Effect.gen(function* () {
                yield* finalizeTurn(context, context.promptSettledStatus ?? "completed");
                const wake = yield* bufferPostSettleWake(notification);
                if (wake.offerContinuation) {
                  yield* offerContinuationRun(notification.sessionId);
                }
              }),
            );
            return;
          }
          if (
            update.sessionUpdate !== "tool_call_update" &&
            update.sessionUpdate !== "plan" &&
            update.sessionUpdate !== "plan_update" &&
            update.sessionUpdate !== "plan_removed" &&
            acpRootSessionUpdateIngestsOutput(notification)
          ) {
            yield* emitProviderRetry(context, "completed");
          }
          yield* applySteerBoundaryUpdate(context, notification);
          if (
            context.outgoingPrompt !== undefined &&
            (update.sessionUpdate === "user_message" ||
              update.sessionUpdate === "user_message_chunk")
          ) {
            // ACP v2 prompt acknowledgments lack a messageId; correlate one full echo by content.
            if (
              context.consumedPromptMessageId === undefined &&
              update.sessionUpdate === "user_message" &&
              Equal.equals(update.content, context.outgoingPrompt)
            ) {
              context.consumedPromptMessageId = update.messageId;
            }
            if (
              context.consumedPromptMessageId !== undefined &&
              context.consumedPromptMessageId === update.messageId
            )
              return;
          }
          switch (update.sessionUpdate) {
            case "state_update": {
              const toolCallId = `${context.nativeTurnId}:requires-action`;
              const existing = context.tools.get(toolCallId);
              if (update.state === "requires_action") {
                yield* emitTool(context, {
                  toolCallId,
                  kind: "other",
                  title: "Action required",
                  status: "requiresAction",
                  data: { state: "requires_action" },
                });
              } else if (existing?.status === "requiresAction") {
                yield* emitTool(context, {
                  ...existing,
                  status: "completed",
                  data: { ...existing.data, state: update.state },
                });
              }
              break;
            }
            case "agent_message_chunk": {
              const text = acpContentBlockDisplayText(update.content);
              if (text !== undefined) {
                if (text.length > 0) {
                  context.deniedPermissionInPrompt = null;
                  if (text.trim().length > 0) {
                    context.cancelledPermissionInPrompt = null;
                  }
                }
                const startsNewAssistantSegment = context.assistant.current === null;
                if (context.pendingInjectedReport.size > 0) {
                  const reportedTaskIds = [...context.pendingInjectedReport];
                  context.pendingInjectedReport.clear();
                  yield* clearMidTurnUnreportedTaskIds(reportedTaskIds);
                } else if (
                  startsNewAssistantSegment &&
                  context.promptSettled &&
                  (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0
                ) {
                  context.earlyInjectedReportObserved = true;
                }
                yield* appendText(context, "assistant", text, update.messageId);
              }
              break;
            }
            case "agent_thought_chunk": {
              const text = acpContentBlockDisplayText(update.content);
              if (text !== undefined) {
                if (text.length > 0) {
                  context.deniedPermissionInPrompt = null;
                }
                yield* appendText(context, "reasoning", text, update.messageId);
              }
              break;
            }
            case "user_message":
            case "agent_message":
            case "agent_thought": {
              if (update.content === undefined) break;
              const text = (update.content ?? [])
                .flatMap((content) => {
                  const display = acpContentBlockDisplayText(content);
                  return display === undefined ? [] : [display];
                })
                .join("\n");
              if (update.sessionUpdate !== "user_message" && text.length > 0) {
                context.deniedPermissionInPrompt = null;
                if (update.sessionUpdate === "agent_message" && text.trim().length > 0) {
                  context.cancelledPermissionInPrompt = null;
                }
              }
              yield* replaceText(
                context,
                update.sessionUpdate === "user_message"
                  ? "user"
                  : update.sessionUpdate === "agent_message"
                    ? "assistant"
                    : "reasoning",
                text,
                update.messageId,
              );
              break;
            }
            case "tool_call_content_chunk": {
              const text =
                update.content.type === "content"
                  ? acpContentBlockDisplayText(update.content.content)
                  : update.content.type === "diff"
                    ? "changes" in update.content
                      ? update.content.patch?.text
                      : update.content.newText
                    : undefined;
              // A diff chunk names files the call changes; the tracked call keeps them for policy.
              const chunkPaths = acpChangedPathsOfToolCall({ content: [update.content] });
              const namesPaths = chunkPaths === "unknown" || chunkPaths.length > 0;
              if (text !== undefined || namesPaths) {
                const stored: AcpToolCallState = context.tools.get(update.toolCallId) ?? {
                  toolCallId: update.toolCallId,
                  status: "inProgress" as const,
                  data: { toolCallId: update.toolCallId },
                };
                const previous = namesPaths
                  ? {
                      ...stored,
                      changedPaths: mergeAcpChangedPaths(stored.changedPaths, chunkPaths),
                    }
                  : stored;
                // Text chunks extend the content list so a later content replacement still shows.
                yield* emitTool(
                  context,
                  text === undefined
                    ? previous
                    : update.content.type === "content" && previous.data.rawOutput === undefined
                      ? {
                          ...previous,
                          data: {
                            ...previous.data,
                            content: appendToolContentText(previous.data.content, text),
                          },
                        }
                      : previous.data.rawOutput === undefined
                        ? setToolOutputText(
                            previous,
                            `${textFromUnknown(previous.data.content) ?? ""}${text}`,
                          )
                        : appendToolOutputText(previous, text),
                );
              }
              break;
            }
            case "compaction_summary_chunk": {
              const text = acpContentBlockDisplayText(update.content);
              if (text !== undefined) {
                const toolCallId = `acp-compaction:${update.compactionId}`;
                const previous = context.tools.get(toolCallId) ?? {
                  toolCallId,
                  kind: "think",
                  title: "Compact context",
                  status: "inProgress" as const,
                  data: { toolCallId },
                };
                yield* emitTool(context, appendToolOutputText(previous, text));
              }
              break;
            }
            case "user_message_chunk": {
              if (update.content.type === "text" && flavor.extractBackgroundToolMutation) {
                const mutations = flavor.extractBackgroundToolMutation(update.content.text);
                const terminalTaskIds = mutations
                  .filter((mutation) => mutation.status !== "running")
                  .map((mutation) => mutation.taskId);
                const reportArrivedBeforeNotice =
                  context.earlyInjectedReportObserved && terminalTaskIds.length > 0;
                if (reportArrivedBeforeNotice) {
                  context.earlyInjectedReportObserved = false;
                  yield* clearMidTurnUnreportedTaskIds(terminalTaskIds);
                }
                for (const mutation of mutations) {
                  const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
                  const previous =
                    toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
                  if (previous !== undefined) {
                    let nextStatus =
                      mutation.status === "running"
                        ? ("inProgress" as const)
                        : mutation.status === "failed"
                          ? ("failed" as const)
                          : ("completed" as const);
                    if (nextStatus !== "inProgress") {
                      yield* markAwaitingBackgroundHydration(context, mutation.taskId);
                      nextStatus = "inProgress";
                    }
                    yield* emitTool(
                      context,
                      appendToolOutputText(
                        { ...previous, status: nextStatus },
                        mutation.appendOutput,
                      ),
                    );
                  }
                  yield* applyBackgroundTaskMutationRunning(mutation);
                  if (mutation.status !== "running" && !reportArrivedBeforeNotice) {
                    yield* markPendingInjectedReport(context, mutation.taskId);
                  }
                }
              }
              if (update.content.type === "text" && flavor.extractSubagentEndNotice) {
                const notice = flavor.extractSubagentEndNotice(update.content.text);
                const subagent =
                  notice !== undefined
                    ? context.subagentsBySessionId.get(notice.childSessionId)
                    : undefined;
                if (
                  notice !== undefined &&
                  subagent !== undefined &&
                  (subagent.task.status === "running" || subagent.task.status === "pending")
                ) {
                  // Agents may answer without hydrating output; finish the subagent so deferred finalize can close.
                  yield* emitSubagent(context, {
                    nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
                    prompt: subagent.task.prompt,
                    title: subagent.task.title,
                    model: subagent.task.model,
                    status: notice.status,
                    childSessionId: notice.childSessionId,
                    result: null,
                    suppressNormalTool: true,
                  });
                }
              }
              break;
            }
            default: {
              const parsed = parseSessionUpdateEvent(notification);
              for (const event of parsed.events) {
                if (event._tag === "ToolCallUpdated") {
                  yield* emitTool(context, event.toolCall, undefined, event.rawPayload);
                } else if (event._tag === "PlanUpdated") {
                  yield* emitPlan(context, event.payload, update.sessionUpdate !== "plan");
                } else if (event._tag === "NoticeReceived") {
                  yield* emitNotice(context, event);
                } else if (event._tag === "UnknownUpdate") {
                  yield* Effect.logDebug("orchestration-v2.acp-unknown-session-update", {
                    driver,
                    sessionId: notification.sessionId,
                    updateType: event.updateType,
                  });
                }
              }
            }
          }
          if (
            !isSteerDeliveryPaused(context) &&
            context.pendingPromptSteers.length > 0 &&
            update.sessionUpdate === "tool_call_update" &&
            (update.status === "completed" || update.status === "failed")
          ) {
            yield* syncSteerDelivery(context);
          }
          yield* rearmDeferredFinalize(context);
        });

        const activeContext = Effect.gen(function* () {
          const context = yield* Ref.get(activeTurn);
          if (context === null) {
            return yield* new EffectAcpErrors.AcpTransportError({
              detail: "ACP agent requested input without an active turn",
              cause: "No active ACP turn",
            });
          }
          return context;
        });

        const beginApprovalRequest = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          params: EffectAcpSchema.RequestPermissionRequest,
          generation: number,
          transportRequestId: string,
          claim?: {
            /** The request without the options Onicode never answers with. */
            readonly answerableParams: EffectAcpSchema.RequestPermissionRequest;
            readonly card?: OnicodeApprovalCard | undefined;
          },
        ) {
          yield* closeTextStreams(context);
          const parsed = parsePermissionRequest(params);
          const tracked =
            params.sessionId === (yield* Ref.get(activeSessionId))
              ? context.tools.get(params.toolCall.toolCallId)
              : undefined;
          const presentation =
            claim === undefined
              ? flavor.approvalPresentation?.(params, parsed, tracked)
              : undefined;
          const approvalOptions = withExtraOptions(
            flavor.approvalOptions?.(claim?.answerableParams ?? params),
            claim?.card?.extraOptions,
          );
          const nativeRequestId = params.toolCall.toolCallId;
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver,
            providerTurnId: context.providerTurnId,
            nativeRequestId,
          });
          const decision = yield* Deferred.make<ProviderApprovalDecision>();
          const nativeResponseAcknowledgement = yield* Deferred.make<
            void,
            EffectAcpErrors.AcpError
          >();
          yield* registerNativeResponseAcknowledgement(
            generation,
            transportRequestId,
            nativeResponseAcknowledgement,
          );
          const now = yield* DateTime.now;
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          // A claimed request is a call of Onicode's own tool, whatever kind the agent gave it.
          const requestKind: ProviderRequestKind =
            claim === undefined
              ? (presentation?.requestKind ?? providerRequestKind(parsed.kind))
              : "permission";
          const prompt =
            claim?.card !== undefined ? claim.card.prompt : (presentation?.prompt ?? parsed.detail);
          const nativeItemRef = { driver, nativeId: nativeRequestId, strength: "weak" as const };
          const ordinal = yield* resolveItemOrdinal(
            context,
            `${context.nativeTurnId}:approval:${nativeRequestId}`,
          );
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: context.providerTurnId,
            nativeRequestRef: nativeItemRef,
            kind: requestKind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: input.providerSessionId,
            },
            createdAt: now,
            resolvedAt: null,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: context.input.threadId,
            runId: context.input.runId,
            parentNodeId: context.input.rootNodeId,
            rootNodeId: context.input.rootNodeId,
            kind: "approval_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: context.input.threadId,
            runId: context.input.runId,
            nodeId,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "approval_request",
            requestId,
            requestKind,
            ...(prompt === undefined ? {} : { prompt }),
            ...(claim?.card?.pushHooks === undefined ? {} : { pushHooks: claim.card.pushHooks }),
            ...(claim?.card?.codeMode === undefined ? {} : { codeMode: claim.card.codeMode }),
            ...(claim?.card?.pushHooksByCwd === undefined
              ? {}
              : { pushHooksByCwd: claim.card.pushHooksByCwd }),
            ...(approvalOptions === undefined ? {} : { options: approvalOptions }),
          };
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(requestId), {
              type: "approval",
              generation,
              sessionId: params.sessionId,
              nativeResponseAcknowledgement,
              requestId,
              transportRequestId,
              decision,
              runtimeRequest,
              node,
              turnItem,
            });
            return updated;
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node,
          });
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver,
            threadId: context.input.threadId,
            runtimeRequest,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem,
          });
          return {
            context,
            decision,
            nativeResponseAcknowledgement,
            requestId,
            transportRequestId,
          } as const;
        });

        const beginUserInputRequest = Effect.fnUntraced(function* (
          makeRequest: (context: ActiveAcpTurn) => Effect.Effect<AcpAdapterUserInputRequest>,
          generation: number,
          transportRequestId: string,
        ) {
          const context = yield* activeContext;
          const request = yield* makeRequest(context);
          yield* closeTextStreams(context);
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver,
            providerTurnId: context.providerTurnId,
            nativeRequestId: request.nativeRequestId,
          });
          const answers = yield* Deferred.make<ProviderUserInputAnswers | null>();
          const nativeResponseAcknowledgement = yield* Deferred.make<
            void,
            EffectAcpErrors.AcpError
          >();
          yield* registerNativeResponseAcknowledgement(
            generation,
            transportRequestId,
            nativeResponseAcknowledgement,
          );
          const now = yield* DateTime.now;
          const nodeId = providerNodeId(request.nativeItemId);
          const turnItemId = providerTurnItemId(request.nativeItemId);
          const nativeItemRef = {
            driver,
            nativeId: request.nativeItemId,
            strength: "weak" as const,
          };
          const ordinal = yield* resolveItemOrdinal(context, request.nativeItemId);
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: context.providerTurnId,
            nativeRequestRef: {
              driver,
              nativeId: request.nativeRequestId,
              strength: "weak",
            },
            kind: "user_input",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: input.providerSessionId,
            },
            createdAt: now,
            resolvedAt: null,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: context.input.threadId,
            runId: context.input.runId,
            parentNodeId: context.input.rootNodeId,
            rootNodeId: context.input.rootNodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: context.input.threadId,
            runId: context.input.runId,
            nodeId,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId,
            questions: [...request.questions],
          };
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(requestId), {
              type: "user_input",
              generation,
              sessionId: request.sessionId ?? context.nativeThreadId,
              nativeResponseAcknowledgement,
              requestId,
              transportRequestId,
              answers,
              runtimeRequest,
              node,
              turnItem,
            });
            return updated;
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node,
          });
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver,
            threadId: context.input.threadId,
            runtimeRequest,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem,
          });
          return {
            answers,
            context,
            nativeResponseAcknowledgement,
            requestId,
            transportRequestId,
          } as const;
        });

        const requestUserInputWithAdmission = Effect.fn("AcpAdapter.requestUserInputWithAdmission")(
          function* (
            generation: number,
            makeRequest: (context: ActiveAcpTurn) => Effect.Effect<AcpAdapterUserInputRequest>,
            transportRequestId: string,
          ) {
            if (!(yield* awaitRequestTurn(generation))) {
              return { answers: null, acknowledgeNativeResponse: Effect.void };
            }
            return yield* runRuntimeCallbackAtGeneration(
              generation,
              beginUserInputRequest(makeRequest, generation, transportRequestId),
            ).pipe(
              Effect.flatMap((pending) => {
                if (Option.isNone(pending)) return Effect.never;
                const { answers, requestId, transportRequestId } = pending.value;
                return Deferred.await(answers).pipe(
                  Effect.flatMap((result) =>
                    runRuntimeCallbackAtGeneration(generation, Effect.succeed(result)).pipe(
                      Effect.flatMap((checked) =>
                        Option.isSome(checked)
                          ? Effect.succeed({
                              acknowledgeNativeResponse: acknowledgeNativeResponse(
                                generation,
                                transportRequestId,
                              ),
                              answers: checked.value,
                            })
                          : Effect.never,
                      ),
                    ),
                  ),
                  Effect.ensuring(
                    runRuntimeCallbackAtGeneration(
                      generation,
                      Ref.update(pendingRuntimeRequests, (current) => {
                        const updated = new Map(current);
                        updated.delete(String(requestId));
                        return updated;
                      }),
                    ).pipe(Effect.asVoid),
                  ),
                );
              }),
            );
          },
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpTransportError({
                detail: "Failed to handle ACP user input request",
                cause,
              }),
          ),
        );

        const cancelPendingRuntimeRequests = Effect.fnUntraced(function* (
          options: { readonly stopMcpCalls: boolean } = { stopMcpCalls: true },
        ) {
          const waiting = turnAttached;
          turnAttached = yield* Deferred.make<boolean>();
          yield* Deferred.succeed(waiting, false);
          // session/cancel does not end the agent's MCP calls; Onicode runs them, so it stops them.
          if (options.stopMcpCalls && runtimeMcpBridge !== undefined) {
            yield* runtimeMcpBridge.stopCalls;
          }
          const requests = yield* Ref.modify(pendingRuntimeRequests, (current) => [
            [...current.values()],
            new Map<string, PendingRuntimeRequest>(),
          ]);
          if (requests.length === 0) return;

          const now = yield* DateTime.now;
          yield* Effect.forEach(
            requests,
            (request) =>
              Effect.gen(function* () {
                const cancelled = yield* request.type === "approval"
                  ? Deferred.succeed(request.decision, "cancel")
                  : Deferred.succeed(request.answers, null);
                if (!cancelled) return;

                yield* emitProviderEvent({
                  type: "runtime_request.updated",
                  driver,
                  threadId: request.node.threadId,
                  runtimeRequest: {
                    ...request.runtimeRequest,
                    status: "cancelled",
                    resolvedAt: now,
                  },
                });
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver,
                  node: {
                    ...request.node,
                    status: "cancelled",
                    completedAt: now,
                  },
                });
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    ...request.turnItem,
                    status: "cancelled",
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }),
            { concurrency: 1, discard: true },
          );
        });

        const mutateCarryoverSubagentStatus = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          status: OrchestrationV2Subagent["status"],
          resultOverride?: string | null,
        ) {
          const now = yield* DateTime.now;
          const result =
            resultOverride !== undefined && resultOverride !== null && resultOverride.length > 0
              ? resultOverride
              : (subagent.task.result ?? (subagent.assistantText || null));
          const completedAt = acpSubagentStatusIsTerminal(status) ? now : null;
          if (subagent.task.status !== status) {
            subagent.lifecycleEpoch += 1;
          }
          subagent.task = {
            ...subagent.task,
            status,
            result,
            completedAt,
            updatedAt: now,
          };
        });

        const projectCarryoverSubagentStatus = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          status: OrchestrationV2Subagent["status"],
          resultOverride?: string | null,
        ) {
          if (acpSubagentStatusIsTerminal(status)) {
            yield* stopSubagentTranscriptFollower(subagent);
            yield* drainSubagentTranscript(subagent, true);
            yield* startSubagentTrailingTranscriptDrain(subagent, status);
            yield* terminalizeSubagentTools(subagent);
          }
          yield* flushSubagentAssistant(subagent);
          yield* mutateCarryoverSubagentStatus(subagent, status, resultOverride);
          const now = subagent.task.updatedAt;
          const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id;
          const nativeItemRef = {
            driver,
            nativeId: nativeTaskId,
            strength: "strong" as const,
          };
          const parentProviderThreadId = subagent.parentProviderThreadId;
          const result = subagent.task.result;
          const completedAt = subagent.task.completedAt;
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: subagent.task.id,
              threadId: subagent.task.threadId,
              runId: subagent.task.runId,
              parentNodeId: subagent.task.parentNodeId,
              rootNodeId: subagent.task.parentNodeId,
              kind: "subagent",
              status,
              countsForRun: false,
              providerThreadId: parentProviderThreadId,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: subagent.task.startedAt,
              completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: subagent.childRootNodeId,
              threadId: subagent.childThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: subagent.childRootNodeId,
              kind: "root_turn",
              status,
              countsForRun: false,
              providerThreadId: subagent.task.providerThreadId,
              providerTurnId: null,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: subagent.task.startedAt,
              completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: subagent.turnItemId,
              threadId: subagent.task.threadId,
              runId: subagent.task.runId,
              nodeId: subagent.task.id,
              providerThreadId: parentProviderThreadId,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: subagent.turnItemOrdinal,
              status,
              title: subagent.task.title,
              startedAt: subagent.task.startedAt,
              completedAt,
              updatedAt: now,
              type: "subagent",
              subagentId: subagent.task.id,
              origin: "provider_native",
              driver,
              providerInstanceId: subagent.task.providerInstanceId,
              childThreadId: subagent.childThreadId,
              prompt: subagent.task.prompt,
              result,
              ...acpSubagentRowBackground(subagent),
            },
          });
          if (acpSubagentStatusIsTerminal(status)) {
            subagent.terminalStatusProjected = true;
          }
        });

        const updateCarryoverSubagentStatus = Effect.fnUntraced(function* (
          nativeIdOrChildSessionId: string,
          status: OrchestrationV2Subagent["status"],
          result?: string | null,
          options?: { readonly project?: boolean },
        ) {
          const carryover = yield* Ref.get(carryoverSubagents);
          if (carryover === null) return false;
          const match = carryover.subagents.find((subagent) => {
            const nativeId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
            return (
              nativeId === nativeIdOrChildSessionId ||
              subagent.childSessionId === nativeIdOrChildSessionId
            );
          });
          if (match === undefined) return false;
          const shouldProject = options?.project !== false;
          if (match.task.status === status) {
            if (!shouldProject || match.terminalStatusProjected) {
              return true;
            }
            yield* projectCarryoverSubagentStatus(match, status, result);
            return true;
          }
          if (match.task.status !== "running" && match.task.status !== "pending") {
            return false;
          }
          if (!shouldProject) {
            yield* mutateCarryoverSubagentStatus(match, status, result);
          } else {
            yield* projectCarryoverSubagentStatus(match, status, result);
          }
          return true;
        });

        const finishSubagentFromNotice = Effect.fnUntraced(function* (notice: {
          readonly childSessionId: string;
          readonly status: "completed" | "failed" | "cancelled";
          readonly result: string | null;
        }) {
          const context = yield* Ref.get(activeTurn);
          const subagent =
            context === null ? undefined : context.subagentsBySessionId.get(notice.childSessionId);
          const known =
            subagent ??
            (yield* Ref.get(carryoverSubagents))?.subagents.find(
              (candidate) =>
                candidate.childSessionId === notice.childSessionId ||
                candidate.task.nativeTaskRef?.nativeId === notice.childSessionId,
            );
          if (known !== undefined && acpSubagentStatusBlocksTurnSettlement(known.task.status)) {
            yield* recordWakeReport(notice.childSessionId, {
              kind: "subagent",
              label: known.task.title ?? known.task.prompt,
              outcome: notice.status,
              childThreadId: known.childThreadId,
            });
          }
          if (context !== null && subagent !== undefined && !context.finalized) {
            if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return;
            yield* emitSubagent(context, {
              nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
              prompt: subagent.task.prompt,
              title: subagent.task.title,
              model: subagent.task.model,
              status: notice.status,
              childSessionId: notice.childSessionId,
              result: notice.result,
              suppressNormalTool: true,
            });
            yield* rearmDeferredFinalize(context);
            return;
          }
          const carryover = yield* Ref.get(carryoverSubagents);
          yield* updateCarryoverSubagentStatus(
            notice.childSessionId,
            notice.status,
            notice.result,
            {
              project:
                carryover !== null &&
                carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
                carryover.projectsLateUpdates,
            },
          );
        });

        applyFinalizedActiveTurnSubagentTerminal = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ) {
          if (flavor.extractSubagentUpdate === undefined) return false;

          const applyTerminal = Effect.fnUntraced(function* (
            subagent: ActiveAcpSubagent,
            update: AcpAdapterSubagentUpdate,
          ) {
            if (!acpSubagentStatusIsTerminal(update.status)) return false;
            if (acpSubagentStatusIsTerminal(subagent.task.status)) {
              if (subagent.terminalStatusProjected || context.finalizedStatus !== "completed") {
                return true;
              }
            }
            if (context.finalizedStatus === "completed") {
              yield* emitSubagent(context, update);
            } else {
              yield* mutateCarryoverSubagentStatus(subagent, update.status, update.result);
            }
            return true;
          });

          const sessionUpdate = notification.update;
          if (
            sessionUpdate.sessionUpdate === "tool_call" ||
            sessionUpdate.sessionUpdate === "tool_call_update"
          ) {
            for (const event of parseSessionUpdateEvent(notification).events) {
              if (event._tag !== "ToolCallUpdated") continue;
              const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
              const subagentUpdate = extractSubagentUpdate(toolCall);
              if (
                subagentUpdate === undefined ||
                !acpSubagentStatusIsTerminal(subagentUpdate.status)
              ) {
                continue;
              }
              const subagent =
                context.subagents.get(subagentUpdate.nativeTaskId) ??
                (subagentUpdate.childSessionId === null
                  ? undefined
                  : context.subagentsBySessionId.get(subagentUpdate.childSessionId)) ??
                context.subagentsBySessionId.get(notification.sessionId);
              if (subagent === undefined) continue;
              const nativeTaskId =
                subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
              if (
                subagentUpdate.nativeTaskId !== nativeTaskId &&
                (subagentUpdate.childSessionId === null ||
                  (subagentUpdate.childSessionId !== subagent.childSessionId &&
                    subagentUpdate.childSessionId !== notification.sessionId))
              ) {
                continue;
              }
              if (yield* applyTerminal(subagent, subagentUpdate)) return true;
            }
          }

          if (
            sessionUpdate.sessionUpdate === "user_message_chunk" &&
            sessionUpdate.content.type === "text" &&
            flavor.extractSubagentEndNotice !== undefined
          ) {
            const notice = flavor.extractSubagentEndNotice(sessionUpdate.content.text);
            const subagent =
              notice === undefined
                ? undefined
                : context.subagentsBySessionId.get(notice.childSessionId);
            if (notice !== undefined && subagent !== undefined) {
              return yield* applyTerminal(subagent, {
                nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                prompt: subagent.task.prompt,
                title: subagent.task.title,
                model: subagent.task.model,
                status: notice.status,
                childSessionId: notice.childSessionId,
                result: null,
                suppressNormalTool: true,
              });
            }
          }

          return false;
        });

        const projectDeferredCarryoverTerminals = Effect.fnUntraced(function* (
          subagents: ReadonlyArray<ActiveAcpSubagent>,
        ) {
          for (const subagent of subagents) {
            if (
              subagent.task.status === "running" ||
              subagent.task.status === "pending" ||
              subagent.terminalStatusProjected
            ) {
              continue;
            }
            yield* projectCarryoverSubagentStatus(
              subagent,
              subagent.task.status,
              subagent.task.result,
            );
          }
        });

        const terminalizeCarryoverSubagents = Effect.fnUntraced(function* (
          carryover: AcpCarryoverSubagents | null,
          status: "interrupted" | "failed" = "interrupted",
        ): Effect.fn.Return<void> {
          if (carryover === null) return;
          for (const subagent of carryover.subagents) {
            yield* terminalizeSubagentTools(subagent);
            if (acpSubagentStatusIsTerminal(subagent.task.status)) {
              if (!subagent.terminalStatusProjected) {
                yield* projectCarryoverSubagentStatus(
                  subagent,
                  subagent.task.status,
                  subagent.task.result,
                );
              }
              continue;
            }
            yield* projectCarryoverSubagentStatus(subagent, status);
          }
        });

        // Only the flavor's own start marker counts: agents also send late
        // updates for the previous prompt (Kiro's context usage) and echoes
        // that arrive before they would honor a cancel.
        const markPromptStarted = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ) {
          const promptStarts = flavor.cancelAfterPromptStarts?.isStart;
          if (promptStarts === undefined) return;
          const context = yield* Ref.get(activeTurn);
          if (context === null || context.nativeThreadId !== notification.sessionId) return;
          if (!(yield* Deferred.isDone(context.promptDispatched))) return;
          if (!promptStarts(notification.update)) return;
          yield* Deferred.succeed(context.promptStarted, undefined);
        });
        // The client offers a suggestion only while its run is the thread's latest completed run,
        // so one sent before the prompt response still lands on the right turn.
        const offerPromptSuggestion = Effect.fnUntraced(function* (
          sessionId: string,
          suggestions: ReadonlyArray<{
            readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
          }>,
        ) {
          const turn = yield* Ref.get(lastPromptedTurn);
          if (
            turn === null ||
            turn.nativeThreadId !== sessionId ||
            acpIsProviderContinuationMessage(turn.input.message) ||
            !(yield* promptSuggestionsEnabled)
          ) {
            return;
          }
          // Accepting inserts plain text, so only text-only suggestions can be offered.
          const textOnly = suggestions.find((suggestion) =>
            suggestion.prompt.every((block) => block.type === "text"),
          );
          // Each update replaces the list, so one with nothing offerable withdraws the last.
          const text =
            textOnly === undefined
              ? null
              : offerablePromptSuggestion(
                  turn.input,
                  textOnly.prompt
                    .map((block) => (block.type === "text" ? block.text : ""))
                    .join(""),
                );
          yield* emitProviderEvent({
            type: "prompt_suggestion.updated",
            driver,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            text: text ?? "",
          });
        });
        const projectAcpRuntimeSessionUpdateEffect =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(
            function* (rawNotification: EffectAcpSchema.SessionNotification) {
              if (flavor.ignoreSessionUpdate?.(rawNotification) === true) return;
              if (rawNotification.update.sessionUpdate === "prompt_suggestions_update") {
                if (!sessionUpdateIsReplay(rawNotification)) {
                  yield* offerPromptSuggestion(
                    rawNotification.sessionId,
                    rawNotification.update.suggestions,
                  );
                }
                return;
              }
              // Replayed history feeds snapshots only; it must not drive live turn or wake state.
              if (sessionUpdateIsReplay(rawNotification)) {
                const normalized =
                  flavor.normalizeSessionUpdate?.(rawNotification) ?? rawNotification;
                yield* projectExtractedContextUsage(normalized, false);
                yield* recordLoadedHistory(normalized, false);
                return;
              }
              yield* notePromptProgress(rawNotification);
              const nativePromptId = flavor.forkFromTurn?.nativeTurnId(rawNotification);
              if (nativePromptId !== undefined) {
                const context = yield* Ref.get(activeTurn);
                if (context !== null && context.nativeThreadId === rawNotification.sessionId) {
                  context.nativePromptId ??= nativePromptId;
                }
              }
              const injectedSteerId = flavor.steering?.injectedSteerId?.(rawNotification);
              if (injectedSteerId !== undefined) {
                yield* Deferred.succeed(steerInjection(injectedSteerId), undefined);
              }
              yield* markPromptStarted(rawNotification);
              const embedded = embeddedTerminalIdsFromSessionUpdate(rawNotification);
              if (embedded !== undefined) {
                rememberEmbeddedTerminals({
                  ...embedded,
                  sessionId: rawNotification.sessionId,
                });
              }
              const notification =
                clientTerminals === undefined
                  ? rawNotification
                  : resolveEmbeddedTerminalContent(
                      rawNotification,
                      clientTerminals.readOutputSnapshot,
                    );
              if (notification.update.sessionUpdate === "available_commands_update") {
                const sessionId = rawNotification.sessionId;
                const advertisedCommands = notification.update.availableCommands;
                yield* SubscriptionRef.update(advertisedCommandNames, (current) => {
                  const updated = new Map(current);
                  updated.set(
                    sessionId,
                    new Set(advertisedCommands.map((command) => command.name.trim().toLowerCase())),
                  );
                  return updated;
                });
                yield* flavor.onAvailableCommandsUpdate?.(advertisedCommands) ?? Effect.void;
              }
              if (
                notification.update.sessionUpdate === "config_option_update" ||
                notification.update.sessionUpdate === "current_mode_update"
              ) {
                if (notification.update.sessionUpdate === "config_option_update") {
                  const updatedConfigOptions = yield* runtime.getConfigOptions;
                  const modelOption = findModelConfigOption(updatedConfigOptions);
                  const currentModel =
                    modelOption?.type === "select" ? modelOption.currentValue.trim() : "";
                  if (currentModel.length > 0) {
                    yield* Ref.set(lastAppliedModel, currentModel);
                    const currentTurn = yield* Ref.get(activeTurn);
                    if (
                      currentTurn !== null &&
                      !currentTurn.finalized &&
                      currentTurn.nativeThreadId === notification.sessionId
                    ) {
                      currentTurn.executedModel = currentModel;
                    }
                  }
                }
                yield* publishSessionConfiguration(runtime);
              }
              const normalized = flavor.normalizeSessionUpdate?.(notification) ?? notification;
              // Turn projection misses compactions that finish while idle or after settlement.
              if (
                normalized.update.sessionUpdate === "compaction_update" &&
                normalized.update.status === "completed"
              ) {
                yield* markSessionCompacted(normalized.sessionId, normalized.update.compactionId);
              }
              yield* handleSessionUpdate(normalized);
            },
            Effect.mapError(
              (cause) =>
                new EffectAcpErrors.AcpTransportError({
                  detail: "Failed to project an ACP session update",
                  cause,
                }),
            ),
          );
        // Counted before the callback permit, so silent-prompt retirement sees output still queued.
        let promptActivitySeq = 0;
        const projectAcpRuntimeSessionUpdate = (
          handlerGeneration: number,
          rawNotification: EffectAcpSchema.SessionNotification,
        ) =>
          Effect.suspend(() => {
            if (ACP_PROMPT_ACTIVITY_UPDATES.has(rawNotification.update.sessionUpdate)) {
              const currentTurn = Ref.getUnsafe(activeTurn);
              const update = rawNotification.update;
              const isSilentBackgroundCommandProgress =
                currentTurn !== null &&
                !currentTurn.replyOpen &&
                flavor.postSettleCommandHold !== undefined &&
                flavor.steersWithPrompt !== undefined &&
                update.sessionUpdate === "tool_call_update" &&
                (update.status === undefined || update.status === "in_progress") &&
                (() => {
                  const existing = currentTurn.tools.get(update.toolCallId);
                  return existing !== undefined && isDetachableOpenPromptCommand(existing);
                })();
              if (!isSilentBackgroundCommandProgress) {
                promptActivitySeq += 1;
              }
            }
            return runRuntimeCallbackAtGeneration(
              handlerGeneration,
              projectAcpRuntimeSessionUpdateEffect(rawNotification),
            );
          }).pipe(Effect.asVoid);

        // Post-settle background work retains the latest turn policy.
        const clientPolicyContext = Effect.map(Ref.get(activeTurn), (context) => ({
          policy: context?.input.runtimePolicy ?? latestRuntimePolicy,
          turnKey: context === null ? null : String(context.providerTurnId),
        }));

        const denyClientRequest = (operation: string, disposition: "ask" | "deny") =>
          Effect.logWarning("ACP client policy denied a client-mediated operation", {
            operation,
            disposition,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                EffectAcpErrors.AcpRequestError.internalError(
                  disposition === "ask"
                    ? `The active Onicode runtime policy requires approval for ${operation}. Request permission with session/request_permission before retrying.`
                    : `The active Onicode runtime policy does not allow ${operation}.`,
                ),
              ),
            ),
          );

        const guardClientTerminalCreate = clientPolicyContext.pipe(
          Effect.flatMap(({ policy, turnKey }) => {
            const disposition = acpClientExecuteDisposition(policy);
            if (
              disposition === "allow" ||
              (disposition === "ask" && clientPolicyGrants.allowsExecute(turnKey))
            ) {
              return Effect.void;
            }
            return denyClientRequest("terminal/create", disposition);
          }),
        );

        const wireAcpRuntimeTerminalHandlers = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
        ) {
          if (clientTerminals === undefined) return;
          yield* targetRuntime.handleCreateTerminal((request) =>
            guardClientTerminalCreate.pipe(Effect.andThen(clientTerminals.create(request))),
          );
          yield* targetRuntime.handleTerminalOutput(clientTerminals.output);
          yield* targetRuntime.handleTerminalWaitForExit(clientTerminals.waitForExit);
          yield* targetRuntime.handleTerminalKill(clientTerminals.kill);
          yield* targetRuntime.handleTerminalRelease(clientTerminals.release);
        });

        const wireAcpRuntimeMcpHandlers = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
          mcpBridge: AcpMcpOverAcpBridge | undefined,
        ) {
          if (mcpBridge === undefined) return;
          const mapMcpBridgeError = Effect.mapError(
            (error: Error) =>
              new EffectAcpErrors.AcpRequestError({
                code: -32603,
                errorMessage: error.message,
                cause: error,
              }),
          );
          yield* targetRuntime.handleMcpConnect((request) =>
            mcpBridge.connect(request).pipe(mapMcpBridgeError),
          );
          yield* targetRuntime.handleMcpMessage((request) =>
            mcpBridge.message(request).pipe(mapMcpBridgeError),
          );
          yield* targetRuntime.handleMcpNotification((request) =>
            mcpBridge.notification(request).pipe(mapMcpBridgeError),
          );
          yield* targetRuntime.handleMcpDisconnect((request) =>
            mcpBridge.disconnect(request).pipe(mapMcpBridgeError),
          );
        });

        // The adopted response never passes through the raw session-update
        // handler, so this is its one catalog publication.
        const adoptLateSessionSetup = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
          result: AcpSessionRuntime.AcpSessionRuntimeStartResult,
          provisionalBuildSnapshot: AcpNativeBuildConfiguration | undefined,
        ) {
          const current = yield* Ref.get(activeSessionSetup);
          if (current === null || current.sessionId !== result.sessionId) {
            return;
          }
          yield* Ref.set(activeSessionSetup, result);
          yield* resetPublishedCatalogKey;
          // The selection was configured against the provisional setup's
          // options, so the next turn re-applies it against the real ones.
          yield* Ref.set(activeSelection, null);
          yield* Ref.set(activeInteractionMode, null);
          // A build snapshot saved before the adoption was seen holds the
          // provisional state; one saved by a deferred openSession
          // configuration already read the adopted options and stays.
          if (
            provisionalBuildSnapshot !== undefined &&
            nativeBuildConfigurationBySessionId.get(result.sessionId) === provisionalBuildSnapshot
          ) {
            nativeBuildConfigurationBySessionId.delete(result.sessionId);
          }
          yield* refreshModelSwitchCapability;
          yield* publishSessionConfiguration(targetRuntime);
        });

        const wireAcpRuntimeHandlers = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
          handlerGeneration: number,
          handlerOptions: {
            readonly sessionUpdates?: boolean;
            readonly terminals?: boolean;
            readonly mcp?: boolean;
            readonly scope?: Scope.Scope;
          } = {},
        ) {
          yield* targetRuntime.getEvents().pipe(
            Stream.runForEach((event) => {
              if (event._tag === "EventStreamBarrier") {
                return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
              }
              return runRuntimeCallbackAtGeneration(
                handlerGeneration,
                Effect.andThen(
                  event._tag === "ConfigOptionsUpdated"
                    ? refreshModelSwitchCapability
                    : event._tag === "SessionSetupAdopted"
                      ? Effect.suspend(() => {
                          const adopt = adoptLateSessionSetup(
                            targetRuntime,
                            event.result,
                            nativeBuildConfigurationBySessionId.get(event.result.sessionId),
                          );
                          if (lateSessionSetup.openSessionConfigured) return adopt;
                          lateSessionSetup.pending = adopt;
                          return Effect.void;
                        })
                      : Effect.void,
                  flavor.onSessionEvent?.(event, input.runtimePolicy.cwd ?? process.cwd()) ??
                    Effect.void,
                ),
              ).pipe(Effect.asVoid);
            }),
            Effect.forkIn(handlerOptions.scope ?? runtimeScope ?? sessionScope),
          );
          const requestUserInput = (
            request: AcpAdapterUserInputRequest,
            requestContext: EffectAcpProtocol.AcpRequestContext,
          ) =>
            requestUserInputWithAdmission(
              handlerGeneration,
              () => Effect.succeed(request),
              requestContext.requestId,
            );
          const clientFileSystem = flavor.clientFileSystem;
          if (clientFileSystem !== undefined) {
            yield* targetRuntime.handleReadTextFile((request) =>
              clientPolicyContext.pipe(
                Effect.flatMap(({ policy }) =>
                  clientFileSystem.readTextFile(request, policy, input.threadId),
                ),
              ),
            );
            const writeTextFile = clientFileSystem.writeTextFile;
            if (writeTextFile !== undefined) {
              yield* targetRuntime.handleWriteTextFile((request) =>
                clientPolicyContext.pipe(
                  Effect.flatMap(({ policy }) =>
                    writeTextFile(request, policy.cwd, policy.workspace?.extraRoots ?? []),
                  ),
                ),
              );
            }
          }
          if (handlerOptions.mcp !== false) {
            yield* wireAcpRuntimeMcpHandlers(targetRuntime, runtimeMcpBridge);
          }
          if (handlerOptions.terminals !== false) {
            yield* wireAcpRuntimeTerminalHandlers(targetRuntime);
          }
          if (handlerOptions.sessionUpdates !== false) {
            yield* targetRuntime.handleSessionUpdate((rawNotification) =>
              projectAcpRuntimeSessionUpdate(handlerGeneration, rawNotification),
            );
          }
          yield* targetRuntime.handleRequestPermission((nativeParams, requestContext) =>
            Effect.gen(function* () {
              if (
                postSettleContinuationEnabled &&
                flavor.wakeOnDetachedRequest &&
                nativeParams.sessionId !== (yield* Ref.get(activeSessionId))
              ) {
                return { outcome: { outcome: "cancelled" } } as const;
              }
              const trackedTurn = yield* Ref.get(activeTurn);
              const params =
                trackedTurn !== null && nativeParams.sessionId === (yield* Ref.get(activeSessionId))
                  ? withTrackedPermissionToolCall(
                      nativeParams,
                      trackedTurn.tools.get(nativeParams.toolCall.toolCallId),
                    )
                  : nativeParams;
              const transportRequestId = requestContext.requestId;
              const permissionQuestion = flavor.extractPermissionQuestion?.(params);
              if (permissionQuestion !== undefined) {
                const userInput = yield* requestUserInputWithAdmission(
                  handlerGeneration,
                  (context) =>
                    applySteerBoundaryPermissionRequest(context, params).pipe(
                      Effect.as({
                        nativeItemId: `${params.sessionId}:question:${params.toolCall.toolCallId}`,
                        nativeMethod: "session/request_permission",
                        nativeRequestId: params.toolCall.toolCallId,
                        sessionId: params.sessionId,
                        nativeSessionId: params.sessionId,
                        questions: [permissionQuestion.question],
                      }),
                    ),
                  transportRequestId,
                );
                const response =
                  userInput.answers === null
                    ? undefined
                    : permissionQuestion.respond(userInput.answers);
                yield* userInput.acknowledgeNativeResponse;
                return response ?? ({ outcome: { outcome: "cancelled" } } as const);
              }
              const answerableParams =
                flavor.answerablePermissionOptions === undefined
                  ? params
                  : { ...params, options: flavor.answerablePermissionOptions(params) };
              const dispositionFor = (
                policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
                request: EffectAcpSchema.RequestPermissionRequest,
              ) =>
                (flavor.permissionDisposition ?? acpPermissionDisposition)(policy, request, {
                  threadId: input.threadId,
                });
              // Kiro leaves the kind off the permission request for a `tool_call` it already
              // sent, so policy takes it and the call's changed paths from that tool. Tool ids
              // are only unique within a session and these are the root session's tools, so
              // callers pass no tool for another session's request.
              const policyRequest = (knownTool: AcpToolCallState | undefined) =>
                withTrackedChangedPaths(
                  params.toolCall.kind == null &&
                    knownTool?.kind !== undefined &&
                    (params.subject?.type !== "command" || knownTool.kind === "execute")
                    ? { ...params, toolCall: { ...params.toolCall, kind: knownTool.kind } }
                    : params,
                  unreadToolCalls.has(params.sessionId, params.toolCall.toolCallId)
                    ? withUnknownChangedPaths(knownTool, params.toolCall.toolCallId)
                    : knownTool,
                );
              const arrivalTool =
                trackedTurn !== null && params.sessionId === (yield* Ref.get(activeSessionId))
                  ? trackedTurn.tools.get(params.toolCall.toolCallId)
                  : undefined;
              const claimed = flavor.claimsPermission?.(params) === true;
              // The provider's own ask would come before Onicode's card for the same script.
              const onicodeRunCode =
                !claimed &&
                flavor.ownsRunCodeApproval !== true &&
                isOnicodeRunCodeRequest(params, arrivalTool);
              if (
                (followsAgentWorkState &&
                  (claimed ||
                    (!onicodeRunCode &&
                      dispositionFor(latestRuntimePolicy, policyRequest(arrivalTool)) ===
                        "ask"))) ||
                (postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
              ) {
                if (!(yield* awaitRequestTurn(handlerGeneration)))
                  return { outcome: { outcome: "cancelled" } } as const;
              }
              const admitted = yield* runRuntimeCallbackAtGeneration(
                handlerGeneration,
                Effect.gen(function* () {
                  const context = followsAgentWorkState
                    ? yield* Ref.get(activeTurn)
                    : yield* activeContext;
                  const policy = context?.input.runtimePolicy ?? latestRuntimePolicy;
                  const onicode =
                    claimed && flavor.onicodePermission !== undefined
                      ? yield* flavor.onicodePermission({
                          threadId: input.threadId,
                          policy,
                          request: params,
                        })
                      : undefined;
                  const disposition = onicodeRunCode
                    ? "allow"
                    : onicode === undefined
                      ? dispositionFor(
                          policy,
                          policyRequest(
                            params.sessionId === (yield* Ref.get(activeSessionId))
                              ? context?.tools.get(params.toolCall.toolCallId)
                              : undefined,
                          ),
                        )
                      : onicode._tag === "Allow"
                        ? "allow"
                        : onicode._tag === "Deny"
                          ? "deny"
                          : "ask";
                  if (disposition === "allow") {
                    const optionId = selectAutoApprovedPermissionOption(answerableParams);
                    return {
                      _tag: "Immediate" as const,
                      response:
                        optionId === undefined
                          ? ({ outcome: { outcome: "cancelled" } } as const)
                          : ({ outcome: { outcome: "selected", optionId } } as const),
                    };
                  }
                  const executingPromptSequence = (turn: ActiveAcpTurn): number => {
                    const active = [...turn.activeNativePromptSequences].filter(
                      (seq) => seq > turn.steerNowCancelledUpToSequence,
                    );
                    if (active.length > 0) return Math.min(...active);
                    const live = [...turn.livePromptWireSequences].filter(
                      (seq) => seq > turn.steerNowCancelledUpToSequence,
                    );
                    return live.length > 0 ? Math.min(...live) : turn.promptSequence;
                  };
                  if (disposition === "deny") {
                    const optionId = selectPermissionOptionId(answerableParams, "decline");
                    if (
                      flavor.abortsTurnOnPermissionDeny === true &&
                      optionId !== undefined &&
                      context !== null &&
                      params.sessionId === (yield* Ref.get(activeSessionId))
                    ) {
                      const promptSequence = Math.max(
                        executingPromptSequence(context),
                        context.promptSequence,
                      );
                      const existing =
                        context.deniedPermissionInPrompt?.promptSequence === promptSequence
                          ? context.deniedPermissionInPrompt
                          : null;
                      context.deniedPermissionInPrompt = {
                        promptSequence,
                        source: existing?.source === "user" ? "user" : "policy",
                      };
                    }
                    return {
                      _tag: "Immediate" as const,
                      response:
                        optionId === undefined
                          ? ({ outcome: { outcome: "cancelled" } } as const)
                          : ({ outcome: { outcome: "selected", optionId } } as const),
                    };
                  }
                  const approvalContext = yield* activeContext;
                  if (approvalContext !== null) {
                    yield* applySteerBoundaryPermissionRequest(approvalContext, params);
                  }
                  return {
                    _tag: "Pending" as const,
                    requestPromptSequence: executingPromptSequence(approvalContext),
                    pending: yield* beginApprovalRequest(
                      approvalContext,
                      params,
                      handlerGeneration,
                      transportRequestId,
                      claimed
                        ? {
                            answerableParams,
                            card: onicode?._tag === "Ask" ? onicode.card : undefined,
                          }
                        : undefined,
                    ),
                    onDecision: onicode?._tag === "Ask" ? onicode.onDecision : undefined,
                    extraOptions: onicode?._tag === "Ask" ? onicode.card.extraOptions : undefined,
                  };
                }),
              );
              if (Option.isNone(admitted)) {
                return yield* Effect.never;
              }
              if (admitted.value._tag === "Immediate") {
                const response = admitted.value.response;
                const checked = yield* runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    const nativeResponseAcknowledgement = yield* Deferred.make<
                      void,
                      EffectAcpErrors.AcpError
                    >();
                    yield* registerNativeResponseAcknowledgement(
                      handlerGeneration,
                      transportRequestId,
                      nativeResponseAcknowledgement,
                    );
                    return response;
                  }),
                );
                return Option.isSome(checked) ? checked.value : yield* Effect.never;
              }
              const {
                context,
                decision: pendingDecision,
                requestId,
                transportRequestId: pendingTransportRequestId,
              } = admitted.value.pending;
              const requestPromptSequence = admitted.value.requestPromptSequence;
              const onDecision = admitted.value.onDecision;
              const parsedPermission = parsePermissionRequest(params);
              const answered = yield* Deferred.await(pendingDecision).pipe(
                Effect.onInterrupt(() => onDecision?.("cancel") ?? Effect.void),
                Effect.ensuring(
                  runRuntimeCallbackAtGeneration(
                    handlerGeneration,
                    Ref.update(pendingRuntimeRequests, (current) => {
                      const updated = new Map(current);
                      updated.delete(String(requestId));
                      return updated;
                    }),
                  ).pipe(Effect.asVoid),
                ),
              );
              // A card that never offered "this session" (Kiro's, whose
              // allow_always saves a workspace rule) cannot be answered with
              // it by a stale client or a hand-made respond call.
              const offeredOptions = withExtraOptions(
                flavor.approvalOptions?.(claimed ? answerableParams : params),
                admitted.value.extraOptions,
              );
              const decision =
                answered === "acceptForSession" &&
                offeredOptions !== undefined &&
                !offeredOptions.some((option) => option.decision === "acceptForSession")
                  ? "accept"
                  : answered;
              // Approving one call of Onicode's tool must not let the tool kind through for the turn.
              if (!claimed && (decision === "accept" || decision === "acceptForSession")) {
                clientPolicyGrants.recordApproval({
                  toolKind: parsedPermission.kind,
                  scope: decision === "acceptForSession" ? "session" : "turn",
                  turnKey: String(context.providerTurnId),
                });
              }
              const response = (() => {
                if (decision === "cancel") {
                  return { outcome: { outcome: "cancelled" } } as const;
                }
                const optionId = selectPermissionOptionId(answerableParams, decision);
                return optionId === undefined
                  ? ({ outcome: { outcome: "cancelled" } } as const)
                  : ({ outcome: { outcome: "selected", optionId } } as const);
              })();
              if (onDecision !== undefined) yield* onDecision(decision);
              const checked = yield* runRuntimeCallbackAtGeneration(
                handlerGeneration,
                Effect.gen(function* () {
                  if (
                    flavor.abortsTurnOnPermissionDeny === true &&
                    params.sessionId === (yield* Ref.get(activeSessionId))
                  ) {
                    if (decision === "cancel") {
                      context.cancelledPermissionInPrompt = Math.max(
                        requestPromptSequence,
                        context.promptSequence,
                      );
                    } else if (decision === "decline" && response.outcome.outcome === "selected") {
                      context.deniedPermissionInPrompt = {
                        promptSequence: Math.max(requestPromptSequence, context.promptSequence),
                        source: "user",
                      };
                    }
                  }
                  return response;
                }),
              );
              if (Option.isNone(checked)) return yield* Effect.never;
              yield* acknowledgeNativeResponse(handlerGeneration, pendingTransportRequestId);
              return checked.value;
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new EffectAcpErrors.AcpTransportError({
                    detail: "Failed to handle an ACP permission request",
                    cause,
                  }),
              ),
              holdingAgentRequest(handlerGeneration),
            ),
          );
          yield* targetRuntime.handleElicitation((params, requestContext) =>
            Effect.gen(function* () {
              const transportRequestId = requestContext.requestId;
              if (
                params.mode === "form" &&
                (unknownRecord(params._meta)?.codex_approval_kind === "mcp_tool_call" ||
                  transportRequestId.startsWith("mcp_tool_call_approval_"))
              ) {
                const mcpApprovalDisposition = yield* runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    const context = yield* activeContext;
                    const disposition = acpMcpToolApprovalElicitationDisposition(
                      context.input.runtimePolicy,
                      params,
                      transportRequestId,
                    );
                    if (disposition === undefined || disposition === "ask") {
                      return disposition;
                    }
                    const nativeResponseAcknowledgement = yield* Deferred.make<
                      void,
                      EffectAcpErrors.AcpError
                    >();
                    yield* registerNativeResponseAcknowledgement(
                      handlerGeneration,
                      transportRequestId,
                      nativeResponseAcknowledgement,
                    );
                    return disposition;
                  }),
                );
                if (Option.isNone(mcpApprovalDisposition)) return yield* Effect.never;
                if (mcpApprovalDisposition.value === "allow") {
                  return { action: "accept", content: {} } as const;
                }
              }
              if (
                params.mode === "url" &&
                "url" in params &&
                typeof params.url === "string" &&
                "elicitationId" in params &&
                typeof params.elicitationId === "string"
              ) {
                const onUrlElicitation = flavor.onUrlElicitation;
                if (onUrlElicitation === undefined) {
                  return { action: "cancel" } as const;
                }
                const { elicitationId, url } = params;
                const admitted = yield* runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    const nativeResponseAcknowledgement = yield* Deferred.make<
                      void,
                      EffectAcpErrors.AcpError
                    >();
                    yield* registerNativeResponseAcknowledgement(
                      handlerGeneration,
                      transportRequestId,
                      nativeResponseAcknowledgement,
                    );
                    const accepted = yield* onUrlElicitation({
                      elicitationId,
                      url,
                      message: params.message,
                    });
                    return accepted
                      ? ({ action: "accept" } as const)
                      : ({ action: "decline" } as const);
                  }),
                );
                if (Option.isNone(admitted)) return yield* Effect.never;
                return admitted.value;
              }
              // No card was shown, so the user made no choice; cancel rather than decline.
              if (params.mode !== "form" || !("requestedSchema" in params)) {
                return { action: "cancel" } as const;
              }
              const nativeForm = flavor.extractElicitationForm?.(params);
              const parsedForm =
                nativeForm === undefined
                  ? parseElicitationForm(params.requestedSchema, params.message, {
                      allowOther: unknownRecord(params._meta)?.["cognition.ai/allowOther"] === true,
                    })
                  : undefined;
              const form: ElicitationQuestionForm | undefined =
                nativeForm !== undefined
                  ? withOptionalChoices(nativeForm, params.requestedSchema)
                  : parsedForm === undefined
                    ? undefined
                    : {
                        questions: parsedForm.questions,
                        respond: (answers) => {
                          const content = parsedForm.content(answers);
                          return content === undefined
                            ? { action: "cancel" }
                            : { action: "accept", content };
                        },
                      };
              if (form === undefined) return { action: "cancel" } as const;

              const userInput = yield* requestUserInputWithAdmission(
                handlerGeneration,
                (context) =>
                  Effect.gen(function* () {
                    const elicitationSessionId =
                      "sessionId" in params && typeof params.sessionId === "string"
                        ? params.sessionId
                        : undefined;
                    yield* applySteerBoundaryUserInputRequest(context, elicitationSessionId);
                    const ordinal = yield* Ref.getAndUpdate(
                      nextElicitationOrdinal,
                      (current) => current + 1,
                    );
                    // An ACP session survives a restart, but this counter starts over.
                    const nativeRequestId = `${context.nativeTurnId}:elicitation:${ordinal}`;
                    return {
                      nativeItemId: nativeRequestId,
                      nativeRequestId,
                      ...(elicitationSessionId === undefined
                        ? {}
                        : { sessionId: elicitationSessionId }),
                      questions: form.questions,
                    };
                  }),
                transportRequestId,
              );
              const response =
                userInput.answers === null
                  ? ({ action: "cancel" } as const)
                  : form.respond(userInput.answers);
              yield* userInput.acknowledgeNativeResponse;
              return response;
            }).pipe(holdingAgentRequest(handlerGeneration)),
          );
          if (flavor.registerExtensions !== undefined) {
            yield* flavor.registerExtensions({
              runtime: targetRuntime,
              reportProviderRetry: (notice) =>
                runRuntimeCallbackAtGeneration(handlerGeneration, reportProviderRetry(notice)).pipe(
                  Effect.asVoid,
                ),
              requestUserInput,
              captureProposedPlan,
              lastProposedPlanMarkdown,
              finishSubagent: (notice) =>
                runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    if (yield* Ref.get(stoppedRunQuarantine)) return;
                    if ((yield* Ref.get(activeSessionId)) !== notice.sessionId) return;
                    yield* finishSubagentFromNotice(notice);
                  }),
                ).pipe(Effect.asVoid),
              markSessionCompacted: (sessionId) =>
                runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  markSessionCompacted(sessionId),
                ).pipe(Effect.asVoid),
              reportForegroundWork: (notice) =>
                runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    if (yield* Ref.get(stoppedRunQuarantine)) return;
                    if ((yield* Ref.get(activeSessionId)) === notice.sessionId) {
                      rootForegroundWork = notice.state;
                    }
                    const context = yield* Ref.get(activeTurn);
                    if (
                      context === null ||
                      context.finalized ||
                      context.interrupted ||
                      context.nativeThreadId !== notice.sessionId
                    )
                      return;
                    if (notice.state === "running") {
                      context.workAccepted = true;
                    } else if (context.workAccepted) {
                      yield* context.recordPromptDelivery;
                      yield* Deferred.succeed(context.foregroundIdle, undefined);
                      yield* finalizeTurn(context, "completed");
                    }
                  }),
                ).pipe(Effect.asVoid),
              applyBackgroundTaskMutation: (incoming) =>
                runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    if (yield* Ref.get(stoppedRunQuarantine)) return;
                    if ((yield* Ref.get(activeSessionId)) !== incoming.sessionId) return;
                    const context = yield* backgroundCommandTurn(incoming.taskId);
                    let mutation = incoming;
                    if (
                      incoming.status !== "running" &&
                      context !== undefined &&
                      (incoming.report?.kind === "command" ||
                        context.backgroundCommands.has(incoming.taskId))
                    ) {
                      const previous = context.backgroundCommands.get(incoming.taskId);
                      const toolCallId = context.toolCallIdsByBackgroundTaskId.get(incoming.taskId);
                      const tool =
                        toolCallId === undefined ? undefined : context.tools.get(toolCallId);
                      const output =
                        incoming.output ??
                        previous?.output ??
                        (tool === undefined ? undefined : toolOutputText(tool));
                      // Missing exit codes decode as success; they cannot undo a known failure.
                      const completion = {
                        status: previous?.status === "failed" ? "failed" : incoming.status,
                        ...(output === undefined ? {} : { output }),
                      };
                      context.backgroundCommands.set(incoming.taskId, completion);
                      mutation = { ...incoming, ...completion };
                    }
                    if (
                      mutation.status !== "running" &&
                      mutation.report !== undefined &&
                      !(yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(mutation.taskId)
                    ) {
                      yield* recordWakeReport(mutation.taskId, {
                        ...mutation.report,
                        outcome: mutation.status,
                      });
                    }
                    yield* applyLateBackgroundMutation(mutation.sessionId, mutation);
                    if (mutation.status !== "running") {
                      yield* finishRegisteredBackgroundTool({
                        taskId: mutation.taskId,
                        status: mutation.status,
                        ...(mutation.output === undefined ? {} : { output: mutation.output }),
                      });
                    }
                  }),
                ).pipe(Effect.asVoid),
            });
          }
        });

        const makeRuntimeMcpBridge = Effect.fnUntraced(function* (
          mcpContext: AcpMcpContext,
          scope: Scope.Scope,
        ) {
          if (mcpContext.endpoint === undefined || mcpContext.authorization === undefined) {
            return undefined;
          }
          const mcpBridge = yield* makeAcpMcpOverAcpBridge({
            endpoint: mcpContext.endpoint,
            authorization: mcpContext.authorization,
            allocateConnectionId: random.uuidV4(),
          });
          yield* Scope.addFinalizer(scope, mcpBridge.dispose);
          return mcpBridge;
        });
        // Its tools carry ONICODE_THREAD_ID, so port discovery must scan while the agent runs:
        // from its spawn until it exits or its runtime closes.
        const trackAgentProcess = (
          mcpContext: AcpMcpContext,
          scope: Scope.Scope,
          agentTracking: AcpAgentTracking,
        ) => {
          const trackAgent = host.trackAgent;
          if (trackAgent === undefined || mcpContext.processEnvironment === undefined) {
            return Effect.void;
          }
          return Effect.acquireRelease(
            Effect.sync(() => {
              // It may have exited before its spawn returned.
              if (!agentTracking.ended) agentTracking.release = trackAgent();
            }),
            () => Effect.sync(() => endAcpAgentTracking(agentTracking)),
          ).pipe(Scope.provide(scope));
        };

        const spawnAcpRuntime = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
          resumeSessionId?: string,
        ) {
          if (yield* Ref.get(continuationClosed)) return yield* sessionClosedError();
          if (runtimeScope !== undefined) {
            yield* Scope.close(runtimeScope, Exit.void);
          }
          const scope = yield* Scope.make();
          if (Ref.getUnsafe(continuationClosed)) {
            yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
            return yield* sessionClosedError();
          }
          runtimeScope = scope;
          runtimeStartedAt = yield* Clock.currentTimeMillis;
          runtimeThreadId = threadId;
          const mcpContext = yield* readMcpContext(threadId);
          runtimeMcpBridge = yield* makeRuntimeMcpBridge(mcpContext, runtimeScope);
          const runtimeGeneration = yield* Ref.get(runtimeCallbackGeneration);
          openAgentRequests = new Set();
          const agentTracking: AcpAgentTracking = { ended: false };
          runtime = yield* flavor
            .makeRuntime(
              makeRuntimeInput(
                runtimeGeneration,
                openAgentRequests,
                agentTracking,
                mcpContext,
                resumeSessionId,
              ),
            )
            .pipe(
              Effect.provideService(Scope.Scope, runtimeScope),
              Effect.provideService(SecureRandom.SecureRandom, random),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              Effect.provideService(AgentScope, agentScope),
              Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
            );
          yield* trackAgentProcess(mcpContext, runtimeScope, agentTracking);
        });

        const startAcpRuntime = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
          resumeSessionId?: string,
        ) {
          if (resumeSessionId !== undefined) yield* Ref.set(loadingSessionId, resumeSessionId);
          const startup = Effect.gen(function* () {
            yield* spawnAcpRuntime(threadId, resumeSessionId);
            yield* wireAcpRuntimeHandlers(runtime, yield* Ref.get(runtimeCallbackGeneration));
            return yield* runtime.start();
          });
          return yield* (flavor.withRuntimeStartup?.(startup) ?? startup).pipe(
            Effect.onError(() => Ref.set(loadingSessionId, null)),
          );
        });

        const restartAcpRuntime = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
          resumeSessionId?: string,
        ) {
          yield* spawnAcpRuntime(threadId, resumeSessionId);
          yield* wireAcpRuntimeHandlers(runtime, yield* Ref.get(runtimeCallbackGeneration));
        });

        const startReplacementAcpRuntime = Effect.fnUntraced(
          function* (
            threadId: ThreadId | null,
            commitSessionState: (
              replacement: AcpSessionRuntime.AcpSessionRuntimeStartResult,
            ) => Effect.Effect<void>,
          ) {
            if (yield* Ref.get(continuationClosed)) return yield* sessionClosedError();
            // Committing the replacement clears it.
            yield* reportStartupPhase("launch");
            const previousScope = runtimeScope;
            const previousGeneration = yield* Ref.get(runtimeCallbackGeneration);
            yield* runtimeCallbackPermit.withPermit(awaitAdmittedNativeResponses);

            // Keep live callbacks active until replacement startup succeeds.
            const replacementGeneration = yield* allocateRuntimeCallbackGeneration;
            const replacementScope = yield* Scope.make();
            const replacementStartedAt = yield* Clock.currentTimeMillis;
            if (Ref.getUnsafe(continuationClosed)) {
              yield* Scope.close(replacementScope, Exit.void).pipe(Effect.ignore);
              return yield* sessionClosedError();
            }
            activeReplacementScopes.add(replacementScope);
            const replacementAgentRequests = new Set<string>();
            const replacementAgentTracking: AcpAgentTracking = { ended: false };
            type CandidateLifecycle =
              | { readonly _tag: "Starting" }
              | { readonly _tag: "Terminated"; readonly error: EffectAcpErrors.AcpError }
              | { readonly _tag: "Committed" };
            const candidateLifecycle = yield* Ref.make<CandidateLifecycle>({ _tag: "Starting" });
            const handleCandidateTermination: AcpAdapterRuntimeInput["onTermination"] = (error) =>
              Ref.modify(
                candidateLifecycle,
                (current): readonly [Effect.Effect<void>, CandidateLifecycle] => {
                  if (current._tag === "Committed") {
                    return [
                      handleRuntimeTerminationAtGeneration(replacementGeneration, error),
                      current,
                    ];
                  }
                  return [
                    Effect.void,
                    current._tag === "Terminated"
                      ? current
                      : ({ _tag: "Terminated", error } as const),
                  ];
                },
              ).pipe(Effect.flatten);
            const stagedSessionUpdates: Array<EffectAcpSchema.SessionNotification> = [];
            let handleCandidateSessionUpdate: (
              notification: EffectAcpSchema.SessionNotification,
            ) => Effect.Effect<void, EffectAcpErrors.AcpError> = (notification) =>
              Effect.sync(() => {
                stagedSessionUpdates.push(notification);
              });
            let replacementMcpBridge: AcpMcpOverAcpBridge | undefined;
            const startup = Effect.gen(function* () {
              const mcpContext = yield* readMcpContext(threadId);
              replacementMcpBridge = yield* makeRuntimeMcpBridge(mcpContext, replacementScope);
              const replacementRuntime = yield* flavor
                .makeRuntime(
                  makeRuntimeInput(
                    replacementGeneration,
                    replacementAgentRequests,
                    replacementAgentTracking,
                    mcpContext,
                    undefined,
                    handleCandidateTermination,
                  ),
                )
                .pipe(
                  Effect.provideService(Scope.Scope, replacementScope),
                  Effect.provideService(SecureRandom.SecureRandom, random),
                  Effect.provideService(
                    ChildProcessSpawner.ChildProcessSpawner,
                    childProcessSpawner,
                  ),
                  Effect.provideService(AgentScope, agentScope),
                  Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
                );
              yield* trackAgentProcess(mcpContext, replacementScope, replacementAgentTracking);
              yield* replacementRuntime.handleSessionUpdate((notification) =>
                Effect.suspend(() => handleCandidateSessionUpdate(notification)),
              );
              yield* wireAcpRuntimeMcpHandlers(replacementRuntime, replacementMcpBridge);
              const started = yield* replacementRuntime.start();
              return { replacementRuntime, started };
            });
            const replacementExit = yield* Effect.exit(
              (flavor.withRuntimeStartup?.(startup) ?? startup).pipe(
                Effect.onInterrupt(() => {
                  activeReplacementScopes.delete(replacementScope);
                  return Scope.close(replacementScope, Exit.void).pipe(Effect.ignore);
                }),
              ),
            );
            if (Exit.isFailure(replacementExit)) {
              yield* runtimeCallbackPermit.withPermit(
                quarantineNativeTransportAtGeneration(replacementGeneration),
              );
              activeReplacementScopes.delete(replacementScope);
              yield* Scope.close(replacementScope, Exit.void).pipe(Effect.ignore);
              return yield* Effect.failCause(replacementExit.cause);
            }

            yield* runtimeCallbackPermit
              .withPermit(
                Effect.uninterruptible(
                  Effect.gen(function* () {
                    yield* awaitAdmittedNativeResponses;
                    if (yield* Ref.get(continuationClosed)) {
                      yield* quarantineNativeTransportAtGeneration(replacementGeneration);
                      return yield* sessionClosedError();
                    }
                    yield* wireAcpRuntimeHandlers(
                      replacementExit.value.replacementRuntime,
                      replacementGeneration,
                      {
                        sessionUpdates: false,
                        terminals: false,
                        mcp: false,
                        scope: replacementScope,
                      },
                    );
                    const lifecycle = yield* Ref.modify(
                      candidateLifecycle,
                      (current): readonly [CandidateLifecycle, CandidateLifecycle] =>
                        current._tag === "Terminated"
                          ? [current, current]
                          : [{ _tag: "Committed" }, { _tag: "Committed" }],
                    );
                    if (lifecycle._tag === "Terminated") {
                      return yield* lifecycle.error;
                    }
                    yield* quarantineNativeTransportAtGeneration(previousGeneration);
                    if (Ref.getUnsafe(continuationClosed)) {
                      yield* quarantineNativeTransportAtGeneration(replacementGeneration);
                      activeReplacementScopes.delete(replacementScope);
                      yield* Scope.close(replacementScope, Exit.void).pipe(Effect.ignore);
                      return yield* sessionClosedError();
                    }
                    runtime = replacementExit.value.replacementRuntime;
                    runtimeScope = replacementScope;
                    runtimeStartedAt = replacementStartedAt;
                    activeReplacementScopes.delete(replacementScope);
                    runtimeThreadId = threadId;
                    runtimeMcpBridge = replacementMcpBridge;
                    openAgentRequests = replacementAgentRequests;
                    yield* Ref.set(runtimeCallbackGeneration, replacementGeneration);
                    prepareTerminalEnvironment(
                      yield* readMcpContext(threadId),
                      replacementExit.value.started.sessionId,
                    );
                    yield* wireAcpRuntimeTerminalHandlers(replacementExit.value.replacementRuntime);
                    yield* commitSessionState(replacementExit.value.started);
                    while (true) {
                      const buffered = stagedSessionUpdates.splice(0, stagedSessionUpdates.length);
                      if (buffered.length === 0) {
                        handleCandidateSessionUpdate = (notification) =>
                          projectAcpRuntimeSessionUpdate(replacementGeneration, notification);
                        break;
                      }
                      yield* Effect.forEach(
                        buffered,
                        (notification) =>
                          projectAcpRuntimeSessionUpdateEffect(notification).pipe(
                            Effect.catchCause((cause) =>
                              Effect.logError("failed to replay staged ACP session update", {
                                driver,
                                cause,
                              }),
                            ),
                          ),
                        { discard: true },
                      );
                    }
                    yield* cancelPendingRuntimeRequests();
                    if (previousScope !== undefined) {
                      yield* Scope.close(previousScope, Exit.void).pipe(
                        Effect.catchCause((cause) =>
                          Effect.logError("failed to close replaced ACP runtime scope", {
                            driver,
                            cause,
                          }),
                        ),
                      );
                    }
                  }),
                ),
              )
              .pipe(
                Effect.onError(() =>
                  Ref.get(candidateLifecycle).pipe(
                    Effect.flatMap((lifecycle) =>
                      lifecycle._tag === "Committed"
                        ? // The replacement is live by then, so only the replaced runtime is left.
                          previousScope === undefined
                          ? Effect.void
                          : Scope.close(previousScope, Exit.void).pipe(Effect.ignore)
                        : Effect.suspend(() => {
                            activeReplacementScopes.delete(replacementScope);
                            return Scope.close(replacementScope, Exit.void).pipe(Effect.ignore);
                          }),
                    ),
                  ),
                ),
              );
            return replacementExit.value.started;
          },
          Effect.onError(() => reportStartupPhase(undefined)),
        );

        const commitReplacementSession = Effect.fn("AcpAdapter.commitReplacementSession")(
          function* (
            threadId: ThreadId | null,
            candidate: AcpSessionRuntime.AcpSessionRuntimeStartResult,
          ) {
            rememberTerminalEnvironment(candidate.sessionId, yield* readMcpContext(threadId));
            yield* Ref.update(sessionDeliveryGeneration, (generation) => generation + 1);
            yield* Ref.set(runtimeRestartRequired, false);
            yield* reportStartupPhase(undefined);
            yield* Ref.set(activeSessionId, candidate.sessionId);
            yield* Ref.set(resumedSessionAwaitingFirstPrompt, null);
            yield* setActiveSessionSetup(candidate);
            yield* Ref.set(activeSelection, null);
            yield* Ref.set(activeInteractionMode, null);
            yield* Ref.set(promptInstructionStates, new Map());
            yield* Ref.set(promptRuntimeInstructions, new Map());
            yield* Ref.set(deliveredAppContext, new Map());
            yield* Ref.set(compactionMarkers, new Map());
            yield* Ref.set(completedCompactionIds, new Set());
            yield* Ref.set(snapshot, emptySnapshotState());
            yield* endReleasedTools("failed");
            yield* continuationPermit.withPermit(
              Effect.gen(function* () {
                yield* Ref.update(continuationGeneration, (value) => value + 1);
                yield* Ref.set(stoppedRunQuarantine, false);
                yield* Ref.set(wakeBuffer, []);
                yield* Ref.set(wakeReports, noWakeReports);
                yield* Ref.set(continuationRequested, false);
                yield* Ref.set(runningBackgroundTaskIds, new Set());
                yield* Ref.set(detachedBackgroundCommands, new Map());
                yield* Ref.set(detachedUnawaitedTools, new Map());
                yield* Ref.set(detachedAwaitedToolIds, new Map());
                yield* Ref.set(expiredDetachedToolIds, new Set());
                yield* Ref.set(endedBackgroundTaskIds, new Set());
                yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
                yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
                const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
                if (previousCarryover !== null) {
                  yield* Effect.forEach(
                    previousCarryover.subagents,
                    stopSubagentTranscriptFollower,
                    { discard: true },
                  );
                }
                yield* stopIdleOutlivingSubagents();
                yield* Ref.set(suppressPostSettleMonitorPrompt, false);
                yield* Ref.set(lastTurnRoute, null);
              }),
            );
          },
        );

        // Keep the running process when possible so its terminals and dev servers survive;
        // replace it only when it is gone, on another thread, or fails without answering.
        const startFreshSession = Effect.fnUntraced(function* (threadId: ThreadId | null) {
          const replaceRuntime = () =>
            startReplacementAcpRuntime(threadId, (candidate) =>
              commitReplacementSession(threadId, candidate),
            );
          if (threadId !== runtimeThreadId || (yield* Ref.get(runtimeRestartRequired))) {
            return yield* replaceRuntime();
          }
          const mcpContext = yield* readMcpContext(threadId);
          let committedInPlace = false;
          const opened = yield* Effect.result(
            retireUnlessAnswered(
              runtime.newSession(acpMcpActivation(mcpContext)).pipe(
                Effect.flatMap((started) =>
                  runtimeCallbackPermit.withPermit(
                    Effect.uninterruptible(
                      Effect.gen(function* () {
                        if (
                          (yield* Ref.get(runtimeRestartRequired)) ||
                          (yield* Ref.get(continuationClosed))
                        ) {
                          return undefined;
                        }
                        yield* cancelPendingRuntimeRequests();
                        yield* commitReplacementSession(threadId, started);
                        committedInPlace = true;
                        return started;
                      }),
                    ),
                  ),
                ),
              ),
              () => committedInPlace,
            ),
          );
          if (
            Result.isFailure(opened) &&
            Predicate.isTagged(opened.failure, "AcpRequestError") &&
            !(yield* Ref.get(runtimeRestartRequired))
          ) {
            return yield* opened.failure;
          }
          if (Result.isSuccess(opened) && opened.success !== undefined) return opened.success;
          return yield* replaceRuntime();
        });

        // Read before the session exists: its own config updates replace what the client showed.
        const unsetOptionDefaults = yield* flavor.unsetOptionDefaults ?? Effect.succeed([]);
        const initialStart = yield* Effect.result(
          startAcpRuntime(input.threadId, input.initialNativeThreadId),
        );
        let started;
        if (Result.isSuccess(initialStart)) {
          started = initialStart.success;
        } else {
          const failedMethod =
            "method" in initialStart.failure ? initialStart.failure.method : undefined;
          if (
            input.initialNativeThreadId === undefined ||
            (failedMethod !== "session/load" && failedMethod !== "session/resume")
          ) {
            return yield* initialStart.failure;
          }
          yield* Ref.set(initialSessionActivationFailure, {
            sessionId: input.initialNativeThreadId,
            error: initialStart.failure,
          });
          itemIdentityVersion = 2;
          yield* Ref.set(runtimeRestartRequired, false);
          prepareClaimableTerminalEnvironment(yield* readMcpContext(input.threadId));
          started = yield* startAcpRuntime(input.threadId);
        }
        yield* Ref.set(activeSessionId, started.sessionId);
        yield* Ref.set(
          resumedSessionAwaitingFirstPrompt,
          Result.isSuccess(initialStart) &&
            input.initialNativeThreadId !== undefined &&
            started.sessionId === input.initialNativeThreadId &&
            started.initializeResult.agentCapabilities?.sessionCapabilities?.resume != null &&
            (flavor.preferSessionResume === true ||
              started.initializeResult.agentCapabilities?.loadSession !== true)
            ? started.sessionId
            : null,
        );
        yield* Ref.set(loadingSessionId, null);
        yield* setActiveSessionSetup(started);
        rememberTerminalEnvironment(started.sessionId, yield* readMcpContext(input.threadId));
        yield* runtime.drainEvents;
        const steersWithPrompt = flavor.steersWithPrompt?.(started.initializeResult) === true;
        const capabilities = negotiatedCapabilities(
          yield* readCapabilities,
          started,
          flavor.modelOptionArrivesLate === true,
          flavor.forkFromTurn?.supported(started.initializeResult) === true,
          steersWithPrompt,
          flavor.watchPromptSteerDelivery !== undefined,
        );
        const canLoadSession = started.initializeResult.agentCapabilities?.loadSession === true;
        const canResumeSession =
          started.initializeResult.agentCapabilities?.sessionCapabilities?.resume != null;
        const supportsImagePrompts = acpSupportsImagePrompts({
          flavorSupportsImagePrompts: flavor.supportsImagePrompts,
          negotiatedImage:
            started.initializeResult.agentCapabilities?.promptCapabilities?.image === true,
        });

        // Taken before any relaunch: the agent that would resume this session already failed to.
        const failInitialSessionActivation = Effect.fnUntraced(function* (sessionId: string) {
          const initialFailure = yield* Ref.modify(initialSessionActivationFailure, (failure) =>
            failure?.sessionId === sessionId ? [failure.error, null] : [undefined, failure],
          );
          if (initialFailure !== undefined) {
            return yield* initialFailure;
          }
        });

        const activateSession = Effect.fnUntraced(function* (
          sessionId: string,
          threadId: ThreadId | null,
          spawnedForSession = false,
        ) {
          const mcpContext = yield* readMcpContext(threadId);
          const activationOptions = acpMcpActivation(mcpContext);
          prepareTerminalEnvironment(mcpContext, sessionId);
          yield* Ref.set(loadingSessionId, sessionId);
          const activated = yield* Effect.gen(function* () {
            // A runtime spawned for this session opens it at startup instead of an empty session/new.
            if (spawnedForSession) {
              const started = yield* runtime.start();
              yield* runtimeStartedAfterRestart;
              const usedResumeAtStartup =
                started.sessionId === sessionId &&
                started.initializeResult.agentCapabilities?.sessionCapabilities?.resume != null &&
                (flavor.preferSessionResume === true ||
                  started.initializeResult.agentCapabilities?.loadSession !== true);
              yield* Ref.set(
                resumedSessionAwaitingFirstPrompt,
                usedResumeAtStartup ? started.sessionId : null,
              );
              return started;
            }
            if (canLoadSession || canResumeSession) yield* reportStartupPhase("resume");
            if (!canLoadSession && !canResumeSession) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `ACP driver cannot load or resume session ${sessionId}`,
              });
            }
            const usedResume =
              canResumeSession && (flavor.preferSessionResume === true || !canLoadSession);
            const activatedSession = usedResume
              ? yield* runtime
                  .resumeSession(sessionId, activationOptions)
                  .pipe(retireUnlessAnswered)
              : yield* runtime.loadSession(sessionId, activationOptions);
            yield* Ref.set(
              resumedSessionAwaitingFirstPrompt,
              usedResume ? activatedSession.sessionId : null,
            );
            return activatedSession;
          }).pipe(
            Effect.onError(() => Ref.set(loadingSessionId, null)),
            Effect.ensuring(Effect.suspend(() => reportStartupPhase(undefined))),
          );
          rememberTerminalEnvironment(activated.sessionId, yield* readMcpContext(threadId));
          return activated;
        });

        const validateModelSelection = Effect.fn("AcpAdapter.validateModelSelection")(function* (
          modelSelection: ModelSelection,
        ) {
          const model = flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
          if (
            flavor.applyModelSelection !== undefined ||
            model.length === 0 ||
            model === "default" ||
            model === "auto" ||
            flavor.customModels?.includes(model) === true
          )
            return;
          const option = findModelConfigOption(yield* runtime.getConfigOptions);
          const models = (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models;
          const available =
            option?.type === "select"
              ? flattenSelectChoices(option.options).some((choice) => choice.value === model)
              : models?.availableModels.some((choice) => choice.modelId === model);
          if (available === false) {
            return yield* new AcpModelSelectionError({
              model: modelSelection.model,
              cause: EffectAcpErrors.AcpRequestError.invalidParams(
                "The requested model is not available in this session.",
              ),
            });
          }
        });

        const applySessionModelSelection = Effect.fnUntraced(function* (
          startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult,
          modelSelection: ModelSelection,
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
          unsetOptionDefaults: NonNullable<ModelSelection["options"]> = [],
        ) {
          yield* Ref.set(activeSelection, null);
          yield* Ref.set(lastAppliedModel, undefined);
          const requestedModel = flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
          // Invalid params is the agent refusing the value, and the runtime
          // raises the same code when the session's model option does not offer
          // it. Other failures, such as sign-in or a lost connection, keep their
          // own error.
          const rejectedModel = (error: EffectAcpErrors.AcpError) =>
            error._tag === "AcpRequestError" && error.code === -32602
              ? new AcpModelSelectionError({ model: modelSelection.model, cause: error })
              : error;
          const recordAppliedModel = Effect.fnUntraced(function* (appliedModel: string) {
            const applied = appliedModel.trim();
            if (applied.length === 0) return;
            yield* Ref.set(lastAppliedModel, applied);
            yield* Ref.update(activeSessionSetup, (setup) => {
              const models = setup?.sessionSetupResult.models;
              if (setup === null || models == null || models.currentModelId === applied) {
                return setup;
              }
              return {
                ...setup,
                sessionSetupResult: {
                  ...setup.sessionSetupResult,
                  models: { ...models, currentModelId: applied },
                },
              };
            });
          });
          // Returns false when the live catalog does not offer the model yet.
          const applyCatalogModel = Effect.fnUntraced(function* () {
            // Stored catalog choices can expire; explicitly configured custom IDs
            // are validated by the agent instead.
            const isCustomModel = flavor.customModels?.includes(requestedModel) === true;
            const modelOption = findModelConfigOption(yield* runtime.getConfigOptions);
            const modelState = startResult.sessionSetupResult.models;
            if (modelOption?.type === "select") {
              if (
                !isCustomModel &&
                !flattenSelectChoices(modelOption.options).some(
                  (choice) => choice.value === requestedModel,
                )
              ) {
                return false;
              }
              yield* runtime
                .setConfigOption(modelOption.id, requestedModel, {
                  resendCurrentValue: flavor.alwaysSetModel === true,
                })
                .pipe(Effect.mapError(rejectedModel));
            } else if (
              modelState != null &&
              (isCustomModel ||
                modelState.availableModels.some((model) => model.modelId === requestedModel))
            ) {
              if (modelState.currentModelId !== requestedModel) {
                yield* runtime.setSessionModel(requestedModel).pipe(Effect.mapError(rejectedModel));
              }
            } else {
              return false;
            }
            yield* recordAppliedModel(requestedModel);
            return true;
          });
          let modelPending = false;
          if (flavor.applyModelSelection !== undefined) {
            const applied = yield* flavor
              .applyModelSelection({
                runtime,
                startResult,
                modelSelection,
              })
              .pipe(Effect.mapError(rejectedModel));
            if (applied !== undefined) yield* recordAppliedModel(applied);
          } else if (requestedModel.length > 0 && !(yield* applyCatalogModel())) {
            // The catalog can follow another picked option (a provider switch), so retry the
            // model after those apply. Without one, reject before changing the agent's settings.
            const liveOptions = yield* runtime.getConfigOptions;
            modelPending = (modelSelection.options ?? []).some((selection) =>
              liveOptions.some(
                (option) =>
                  option.id === selection.id &&
                  option.category !== "mode" &&
                  option.category !== "collaboration_mode",
              ),
            );
            if (!modelPending) yield* validateModelSelection(modelSelection);
          }
          const configOptions = yield* runtime.getConfigOptions;
          // A picked mode applies only when the flavor places it within the bound; an unknown mode
          // could be the agent's own skip-approval mode. Modes known to be permission levels are
          // also bounded by the thread's runtime mode, so model options cannot widen it.
          const ceiling =
            flavor.runtimeModeForSessionMode === undefined ||
            (runtimePolicy.maxRuntimeMode !== undefined &&
              isRuntimeModeAbove(runtimePolicy.runtimeMode, runtimePolicy.maxRuntimeMode))
              ? runtimePolicy.maxRuntimeMode
              : runtimePolicy.runtimeMode;
          const isModeChoice = (id: string) =>
            id === ACP_SESSION_MODE_OPTION_ID ||
            configOptions.some(
              (option) =>
                option.id === id &&
                (option.category === "mode" || option.category === "collaboration_mode"),
            );
          const withinCeiling = (selection: { readonly id: string; readonly value: unknown }) => {
            if (ceiling === undefined || ceiling === "full-access" || !isModeChoice(selection.id)) {
              return true;
            }
            const granted =
              typeof selection.value === "string"
                ? flavor.runtimeModeForSessionMode?.(selection.value)
                : undefined;
            return granted !== undefined && !isRuntimeModeAbove(granted, ceiling);
          };
          const explicitSelections = modelSelection.options ?? [];
          const implicitSelections = unsetOptionDefaults.filter(
            (implicit) => !explicitSelections.some((selection) => selection.id === implicit.id),
          );
          const optionSelections = [...explicitSelections, ...implicitSelections].flatMap(
            (selection) => {
              if (flavor.ownedModelOptionIds?.includes(selection.id) === true) return [];
              if (!withinCeiling(selection)) return [];
              return [
                selection.value === ACP_EMPTY_OPTION_VALUE
                  ? { ...selection, value: "" }
                  : selection.value === ACP_LITERAL_EMPTY_OPTION_VALUE
                    ? { ...selection, value: ACP_EMPTY_OPTION_VALUE }
                    : selection,
              ];
            },
          );
          const availableConfigIds = new Set(configOptions.map((option) => option.id));
          const hasNativeConfigWithSyntheticModeId = availableConfigIds.has(
            ACP_SESSION_MODE_OPTION_ID,
          );
          const modeSelection = hasNativeConfigWithSyntheticModeId
            ? undefined
            : optionSelections.find((selection) => selection.id === ACP_SESSION_MODE_OPTION_ID);
          const configSelections = hasNativeConfigWithSyntheticModeId
            ? optionSelections
            : optionSelections.filter((selection) => selection.id !== ACP_SESSION_MODE_OPTION_ID);
          // Probe descriptors union models; skip options absent from the live session and use agent defaults.
          const unsupportedConfigIds = configSelections
            .map((selection) => selection.id)
            .filter((id) => !availableConfigIds.has(id));
          if (unsupportedConfigIds.length > 0) {
            yield* Effect.logWarning(
              "ACP session does not expose requested configuration option(s)",
              {
                driver,
                sessionId: startResult.sessionId,
                optionIds: unsupportedConfigIds,
              },
            );
          }
          for (const selection of configSelections) {
            if (!availableConfigIds.has(selection.id)) continue;
            // Advertised values union models; skip per-model rejections instead of failing session open.
            const option = configOptions.find((candidate) => candidate.id === selection.id);
            if (
              option !== undefined &&
              option.type === "select" &&
              typeof selection.value === "string"
            ) {
              const advertisedValues = option.options.flatMap((entry) =>
                "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
              );
              if (!advertisedValues.includes(selection.value)) continue;
            }
            yield* runtime.setConfigOption(selection.id, selection.value).pipe(
              Effect.catchTags({
                AcpRequestError: (error) =>
                  error.code === -32602
                    ? Effect.logWarning("ACP session rejected a configuration option value", {
                        optionId: selection.id,
                        value: selection.value,
                        detail: error.message,
                      })
                    : Effect.fail(error),
              }),
            );
          }
          // An option such as a provider switch can change which models the agent offers.
          if (modelPending && !(yield* applyCatalogModel())) {
            yield* validateModelSelection(modelSelection);
          }
          return modeSelection;
        });

        const configureSession = Effect.fnUntraced(function* (
          startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult,
          modelSelection: ModelSelection,
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
          unsetOptionDefaults: NonNullable<ModelSelection["options"]> = [],
        ) {
          const modeSelection = yield* applySessionModelSelection(
            startResult,
            modelSelection,
            runtimePolicy,
            unsetOptionDefaults,
          );
          for (const selection of flavor.sessionConfigForPolicy?.(runtimePolicy) ?? []) {
            const option = (yield* runtime.getConfigOptions).find(
              (candidate) => candidate.id === selection.id,
            );
            if (option?.type !== "select" || option.currentValue === selection.value) continue;
            const advertisedValues = option.options.flatMap((entry) =>
              "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
            );
            if (!advertisedValues.includes(selection.value)) continue;
            yield* runtime.setConfigOption(selection.id, selection.value);
          }
          const policyMode = flavor.sessionModeForPolicy?.(runtimePolicy);
          const modeLocked = flavor.lockSessionModeToPolicy && policyMode !== undefined;
          if (policyMode !== undefined) {
            yield* runtime.setMode(policyMode);
          }
          const modeState = yield* runtime.getModeState;
          if (
            !modeLocked &&
            modeSelection !== undefined &&
            typeof modeSelection.value === "string" &&
            modeState?.availableModes.some((mode) => mode.id === modeSelection.value) === true &&
            modeState.currentModeId !== modeSelection.value
          ) {
            yield* runtime.setMode(modeSelection.value);
          }
          const effectiveModeState = yield* runtime.getModeState;
          const effectiveConfigOptions = yield* runtime.getConfigOptions;
          const planSensitiveOptions = effectiveConfigOptions.filter(
            (
              option,
            ): option is Extract<
              EffectAcpSchema.SessionConfigOption,
              { readonly type: "select" }
            > =>
              option.type === "select" &&
              (option.category === "mode" || option.category === "collaboration_mode"),
          );
          if (runtimePolicy.interactionMode === "plan") {
            if (!nativeBuildConfigurationBySessionId.has(startResult.sessionId)) {
              nativeBuildConfigurationBySessionId.set(startResult.sessionId, {
                ...(effectiveModeState === undefined
                  ? {}
                  : { modeId: effectiveModeState.currentModeId }),
                configOptions: planSensitiveOptions.map((option) => ({
                  id: option.id,
                  value: option.currentValue,
                })),
              });
            }
            const planMode = effectiveModeState?.availableModes.find((mode) =>
              isAcpPlanModeId(mode.id),
            );
            if (planMode !== undefined && effectiveModeState?.currentModeId !== planMode.id) {
              yield* runtime.setMode(planMode.id);
            }
            for (const option of planSensitiveOptions) {
              const choices = option.options.flatMap((entry) =>
                "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
              );
              const requested = choices.find(isAcpPlanModeId);
              if (requested !== undefined && option.currentValue !== requested) {
                yield* runtime.setConfigOption(option.id, requested);
              }
            }
          } else {
            const nativeBuild = nativeBuildConfigurationBySessionId.get(startResult.sessionId);
            if (nativeBuild !== undefined) {
              if (
                policyMode === undefined &&
                nativeBuild.modeId !== undefined &&
                effectiveModeState?.currentModeId !== nativeBuild.modeId &&
                effectiveModeState?.availableModes.some(
                  (mode) => mode.id === nativeBuild.modeId,
                ) === true
              ) {
                yield* runtime.setMode(nativeBuild.modeId);
              }
              for (const saved of nativeBuild.configOptions) {
                const option = effectiveConfigOptions.find(
                  (candidate) => candidate.type === "select" && candidate.id === saved.id,
                );
                if (
                  option === undefined ||
                  option.type !== "select" ||
                  (policyMode !== undefined && option.category === "mode")
                )
                  continue;
                const choices = option.options.flatMap((entry) =>
                  "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
                );
                if (option.currentValue !== saved.value && choices.includes(saved.value)) {
                  yield* runtime.setConfigOption(option.id, saved.value);
                }
              }
              nativeBuildConfigurationBySessionId.delete(startResult.sessionId);
            }
          }
          yield* validateModelSelection(modelSelection);
          yield* Ref.set(configuredModes, yield* readModes);
          yield* Ref.set(configuredRuntimeMode, runtimePolicy.runtimeMode);
          yield* publishSessionConfiguration(runtime);
        });

        yield* configureSession(
          started,
          input.modelSelection,
          input.runtimePolicy,
          started.sessionId !== input.initialNativeThreadId ? unsetOptionDefaults : [],
        );
        yield* Ref.set(activeSelection, input.modelSelection);
        yield* Ref.set(activeInteractionMode, input.runtimePolicy.interactionMode);
        const createdAt = yield* DateTime.now;
        let providerSession: OrchestrationV2ProviderSession = {
          id: input.providerSessionId,
          driver,
          providerInstanceId: options.instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: {
            ...capabilities,
            sessions: {
              ...capabilities.sessions,
              supportsModelSwitchInSession:
                capabilities.sessions.supportsModelSwitchInSession ||
                canSwitchModelInSession(
                  yield* runtime.getConfigOptions,
                  (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models,
                ),
            },
          },
          createdAt,
          updatedAt: createdAt,
          lastError: null,
        };
        // Config options can first offer a model after setup, e.g. when a
        // session/load response arrives after replay idle. Upgrade-only: a
        // later partial config update must not revoke the switch mid-session.
        refreshModelSwitchCapability = Effect.gen(function* () {
          if (providerSession.capabilities.sessions.supportsModelSwitchInSession) {
            return;
          }
          const supportsModelSwitchInSession = canSwitchModelInSession(
            yield* runtime.getConfigOptions,
            (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models,
          );
          if (!supportsModelSwitchInSession) {
            return;
          }
          const updatedAt = yield* DateTime.now;
          const { capabilities } = providerSession;
          providerSession = {
            ...providerSession,
            capabilities: {
              ...capabilities,
              sessions: { ...capabilities.sessions, supportsModelSwitchInSession },
            },
            updatedAt,
          };
          yield* emitProviderEvent({ type: "provider_session.updated", driver, providerSession });
        });
        reportStartupPhase = Effect.fn("AcpAdapter.reportStartupPhase")(function* (
          requested: string | undefined,
        ) {
          const updatedAt = yield* DateTime.now;
          // `launch` describes the next turn, so an open turn (one being stopped too) never shows it.
          const phase =
            requested ??
            (Ref.getUnsafe(runtimeRestartRequired) && Ref.getUnsafe(activeTurn) === null
              ? "launch"
              : undefined);
          if (providerSession.startupPhase === phase) return;
          const { startupPhase: _reported, ...reported } = providerSession;
          providerSession = {
            ...reported,
            ...(phase === undefined ? {} : { startupPhase: phase }),
            updatedAt,
          };
          yield* emitProviderEvent({ type: "provider_session.updated", driver, providerSession });
        });
        reportRuntimeGone = Effect.suspend(() =>
          providerSession.startupPhase === undefined ? reportStartupPhase(undefined) : Effect.void,
        );
        // An agent that exited while the session opened found these reports unset.
        yield* reportRuntimeGone;
        lateSessionSetup.openSessionConfigured = true;
        const pendingLateSessionSetup = lateSessionSetup.pending;
        lateSessionSetup.pending = null;
        if (pendingLateSessionSetup !== null) {
          yield* pendingLateSessionSetup;
        }

        const applyLiveModelSelection = Effect.fnUntraced(function* (liveInput: {
          readonly modelSelection: ModelSelection;
          readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
        }) {
          if (flavor.appliesModelSelectionLive !== true) return;
          const currentSelection = yield* Ref.get(activeSelection);
          if (
            currentSelection !== null &&
            modelSelectionsEqual(currentSelection, liveInput.modelSelection)
          ) {
            return;
          }
          const currentSessionSetup = yield* Ref.get(activeSessionSetup);
          if (currentSessionSetup === null) return;
          const modelChanged =
            currentSelection === null || currentSelection.model !== liveInput.modelSelection.model;
          if (modelChanged && !providerSession.capabilities.sessions.supportsModelSwitchInSession) {
            return;
          }
          // A failed live update leaves activeSelection cleared so the next turn applies it again.
          yield* applySessionModelSelection(
            currentSessionSetup,
            liveInput.modelSelection,
            liveInput.runtimePolicy,
            [],
          ).pipe(
            Effect.andThen(validateModelSelection(liveInput.modelSelection)),
            Effect.andThen(Ref.set(activeSelection, liveInput.modelSelection)),
            Effect.andThen(
              Effect.gen(function* () {
                const executedModel = yield* readCurrentSessionModel;
                const currentTurn = yield* Ref.get(activeTurn);
                if (currentTurn !== null && !currentTurn.finalized && executedModel !== undefined) {
                  currentTurn.executedModel = executedModel;
                }
                yield* (
                  flavor.onSessionConfigurationUpdate?.(
                    yield* runtime.getConfigOptions,
                    yield* runtime.getModeState,
                    (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models,
                  ) ?? Effect.void
                );
              }),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.acp-live-selection-failed", { driver, cause }),
            ),
          );
        });

        const providerTurnPayload = (
          context: ActiveAcpTurn,
          status: OrchestrationV2ProviderTurn["status"],
          completedAt: DateTime.Utc | null,
        ): OrchestrationV2ProviderTurn => ({
          id: context.providerTurnId,
          providerThreadId: context.input.providerThread.id,
          nodeId: context.input.rootNodeId,
          runAttemptId: context.input.attemptId,
          nativeTurnRef:
            context.nativePromptId === undefined
              ? { driver, nativeId: context.nativeTurnId, strength: "weak" }
              : { driver, nativeId: context.nativePromptId, strength: "strong" },
          ordinal: context.input.providerTurnOrdinal,
          status,
          startedAt: context.startedAt,
          completedAt,
          ...(context.executedModel === undefined ? {} : { model: context.executedModel }),
          ...(status === "running" || status === "pending"
            ? {}
            : {
                // The prompt tap only captures usage for flavors that declared
                // per-turn counters, so undeclared agents stay unavailable here.
                turnTokenUsage: acpPerTurnPromptUsage(
                  context.promptUsage,
                  context.subagents.size > 0,
                  status,
                  flavor.geminiPromptUsage,
                ),
              }),
        });

        const terminalizeOpenSubagents = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "interrupted" | "failed",
        ) {
          for (const subagent of context.subagents.values()) {
            yield* terminalizeSubagentTools(subagent);
            if (subagent.task.status !== "running" && subagent.task.status !== "pending") {
              continue;
            }
            yield* emitSubagent(context, {
              nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
              prompt: subagent.task.prompt,
              title: subagent.task.title,
              model: subagent.task.model,
              status,
              childSessionId: subagent.childSessionId,
              result: subagent.task.result,
              suppressNormalTool: true,
            });
          }
        });

        const terminalizeOpenRunOwnedItems = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          options: { readonly terminalizeSubagents: boolean },
        ) {
          for (const tool of context.tools.values()) {
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running" || status === "waiting") {
              // Stored as the stopped failure it reads as, so later updates keep it interrupted.
              context.stoppedToolCallIds.add(tool.toolCallId);
              yield* emitTool(context, { ...tool, status: "failed" }, "interrupted");
            }
          }
          if (!options.terminalizeSubagents) return;
          yield* terminalizeOpenSubagents(context, "interrupted");
        });

        const terminalizeOpenForegroundTools = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "completed" | "failed" = "completed",
          options?: { readonly unstartedOnly?: boolean },
        ) {
          for (const tool of context.tools.values()) {
            if (status === "completed" && context.unawaitedToolCallIds.has(tool.toolCallId)) {
              continue;
            }
            if (!acpCompletedTurnShouldTerminalizeTool(tool, { ...flavor, extractSubagentUpdate }))
              continue;
            if (
              options?.unstartedOnly === true &&
              tool.status !== "pending" &&
              !tool.toolCallId.startsWith("acp-compaction:")
            )
              continue;
            yield* emitTool(context, { ...tool, status }, status);
          }
        });

        /**
         * `cancelAfterPromptStarts`: waits until the agent started the prompt or the
         * bound passed since `session/prompt` (since Stop, if none was sent). False
         * when the prompt settled first, so there is nothing to cancel.
         */
        const promptStillRunsAfterHold = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          const hold = flavor.cancelAfterPromptStarts;
          if (hold === undefined) return true;
          if (yield* Deferred.isDone(context.promptStarted)) return true;
          yield* options.testHooks?.onCancelHeld?.() ?? Effect.void;
          const boundPassed = Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const elapsed = now - (context.promptSentAt ?? now);
            yield* Effect.sleep(
              Duration.millis(Math.max(0, Duration.toMillis(hold.bound) - elapsed)),
            );
          });
          return yield* Effect.raceFirst(
            Effect.raceFirst(Deferred.await(context.promptStarted), boundPassed).pipe(
              Effect.as(true),
            ),
            Deferred.await(context.completed).pipe(Effect.as(false)),
          );
        });
        const quarantineStoppedRun = Effect.fnUntraced(function* () {
          yield* continuationPermit.withPermit(
            Effect.gen(function* () {
              yield* Ref.update(continuationGeneration, (value) => value + 1);
              yield* Ref.set(stoppedRunQuarantine, true);
              agentBackgroundWork = null;
              yield* Ref.set(wakeBuffer, []);
              yield* Ref.set(wakeReports, noWakeReports);
              yield* Ref.set(continuationRequested, false);
              yield* Ref.set(runningBackgroundTaskIds, new Set());
              yield* Ref.set(detachedBackgroundCommands, new Map());
              yield* Ref.set(detachedUnawaitedTools, new Map());
              yield* Ref.set(detachedAwaitedToolIds, new Map());
              yield* Ref.set(expiredDetachedToolIds, new Set());
              yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
              const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
              if (previousCarryover !== null) {
                yield* Effect.forEach(previousCarryover.subagents, stopSubagentTranscriptFollower, {
                  discard: true,
                });
              }
              yield* stopIdleOutlivingSubagents();
              yield* Ref.set(lastTurnRoute, null);
            }),
          );
        });

        // Re-applying the thread's mode would undo a deliberate exit, such as leaving plan mode once
        // the plan was approved. Report it instead, so picking the old mode again is a real change.
        const reportAgentModeChanges = Effect.fnUntraced(function* (threadId: ThreadId) {
          const selection = yield* Ref.get(activeSelection);
          if (selection === null || selection.options === undefined) return;
          const configured = yield* Ref.get(configuredModes);
          const live = yield* readModes;
          const changes: Array<{ id: string; from: string; to: string }> = [];
          const options = selection.options.map((option) => {
            const value = live.get(option.id);
            if (
              value === undefined ||
              typeof option.value !== "string" ||
              value === configured.get(option.id) ||
              value === option.value
            ) {
              return option;
            }
            changes.push({ id: option.id, from: option.value, to: value });
            return { ...option, value };
          });
          if (changes.length === 0) return;
          yield* Ref.set(activeSelection, { ...selection, options });
          yield* Ref.set(configuredModes, live);
          yield* emitProviderEvent({
            type: "thread_model_selection.updated",
            driver,
            threadId,
            instanceId: selection.instanceId,
            changes,
          });
        });

        const cancelOutcomeResume = (context: ActiveAcpTurn) => {
          const resumeFiber = context.outcomeResumeFiber;
          context.outcomeResumeFiber = undefined;
          return resumeFiber === undefined
            ? Effect.void
            : Fiber.interrupt(resumeFiber).pipe(Effect.forkDetach, Effect.asVoid);
        };

        interface AcpFinalizeOptions {
          readonly childTurnsContinue?: boolean;
          readonly threadDisposition?: "reusable" | "broken";
          readonly promptDropped?: boolean;
          readonly priorNetworkRetries?: typeof NonNegativeInt.Type;
          readonly recoveryBlocked?: boolean;
        }
        // Synchronous, so a timer can claim the turn under the callback permit and finish it
        // outside: updates landing in the finalization window take that permit too.
        const claimTurnFinalization = (
          context: ActiveAcpTurn,
          status: "completed" | "interrupted" | "failed" | "cancelled",
        ) => {
          if (context.finalized) return undefined;
          const settledStatus = context.interrupted ? "interrupted" : status;
          context.finalizedStatus = settledStatus;
          context.finalizedAtRuntimeExit = runtimeExits;
          context.finalized = true;
          return settledStatus;
        };

        const finishClaimedTurn = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          settledStatus: "completed" | "interrupted" | "failed" | "cancelled",
          failure?: OrchestrationV2ProviderFailure,
          options?: AcpFinalizeOptions,
        ): Effect.fn.Return<void> {
          const threadDisposition =
            options?.threadDisposition ??
            (failure?.code === "CORRUPTED_MEDIA" ? "broken" : "reusable");
          yield* cancelUnsettledReplyVerification(context);
          const watchdog = context.inactivityWatchdog;
          context.inactivityWatchdog = undefined;
          if (watchdog !== undefined) {
            yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
          }
          yield* stopSteerDeliveryPoll(context);
          yield* cancelOutcomeResume(context);
          // A wait the turn ended inside never returns, so it no longer holds its children.
          yield* updateSubagentWaits(context, undefined, null);
          const directStopQuarantine = yield* Ref.get(stoppedRunQuarantine);
          if (flavor.subagentsIdleOnTurnCompletion === true) {
            for (const subagent of context.subagents.values()) {
              if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) continue;
              yield* emitSubagent(context, {
                nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
                prompt: subagent.task.prompt,
                title: subagent.task.title,
                model: subagent.task.model,
                status: settledStatus === "completed" ? "idle" : settledStatus,
                childSessionId: subagent.childSessionId,
                result: null,
              });
            }
          }
          if (settledStatus === "completed") {
            // A quick worker's transcript can lag its roster. Retry once before the turn
            // subscriber leaves, without extending the turn or polling an idle transcript.
            for (const subagent of idleOutlivingSubagents.get(context.nativeThreadId)?.values() ??
              []) {
              if (subagent.wakeTranscript !== "retry") continue;
              yield* drainSubagentTranscript(subagent, true);
              subagent.wakeTranscript = undefined;
            }
            yield* terminalizeOpenForegroundTools(context);
          } else if (settledStatus === "interrupted" || settledStatus === "cancelled") {
            // Nothing owns a cancelled turn's open tools afterwards, not even the agent's exit.
            yield* terminalizeOpenRunOwnedItems(context, {
              terminalizeSubagents: directStopQuarantine,
            });
          }
          if (directStopQuarantine) {
            yield* Effect.forEach(context.subagents.values(), stopSubagentTranscriptFollower, {
              discard: true,
            });
          }
          yield* mcpSessions.clearToolResults(context.input.threadId);
          if (codeModeGrants !== undefined) yield* codeModeGrants.endTurn(context.input.threadId);
          yield* settlePendingPromptSteers(context, settledStatus);
          yield* closeTextStreams(context);
          if (settledStatus === "completed") yield* markClosingAssistantSegments(context);
          // Ingestion may stop at turn.terminal, before a delayed flush would run.
          yield* textEmissionPermit.withPermit(
            Effect.forEach(context.subagents.values(), flushPendingSubagentAssistant, {
              discard: true,
            }),
          );
          if (settledStatus !== "failed") {
            yield* emitProviderRetry(context, settledStatus);
          }
          if (
            compactsContext &&
            isCompactCommand(context.input.message) &&
            settledStatus === "completed"
          ) {
            yield* markSessionCompacted(context.nativeThreadId);
          }
          const now = yield* DateTime.now;
          if (
            compactsContext &&
            isCompactCommand(context.input.message) &&
            settledStatus === "completed" &&
            !context.tools.keys().some((id) => id.startsWith("acp-compaction:"))
          ) {
            context.contextUsage = null;
            yield* Ref.update(contextUsageBySessionId, (current) => {
              const updated = new Map(current);
              updated.delete(context.nativeThreadId);
              return updated;
            });
            const nativeItemId = `${context.nativeTurnId}:compaction`;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "compaction",
                driver,
                status: "completed",
                title: "Context compacted",
                startedAt: context.startedAt,
                completedAt: now,
                updatedAt: now,
              },
            });
          }
          yield* reportAgentModeChanges(context.input.threadId);
          const executedModel =
            flavor.executedModel === undefined
              ? undefined
              : yield* flavor.executedModel(context.nativeThreadId);
          const turn: OrchestrationV2ProviderTurn = {
            ...providerTurnPayload(context, settledStatus, now),
            ...(executedModel === undefined ? {} : { model: executedModel }),
          };
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver,
            threadId: context.input.threadId,
            providerTurn: turn,
          });
          // A native /goal ends with the prompt that set it.
          const previousProviderThread = (yield* Ref.get(providerThreadByNativeSessionId)).get(
            context.nativeThreadId,
          );
          const goalEnded =
            context.input.providerThread.goal != null || previousProviderThread?.goal != null;
          context.nativeMetadata = yield* withDeliveryRecord(
            context.nativeThreadId,
            context.nativeMetadata,
            settledStatus === "completed",
          );
          const recordedMetadata = context.nativeMetadata;
          if (recordedMetadata !== null) {
            yield* Ref.update(nativeMetadataBySessionId, (current) =>
              new Map(current).set(context.nativeThreadId, recordedMetadata),
            );
          }
          const pendingBackgroundTasks =
            settledStatus === "completed" && !directStopQuarantine
              ? [
                  ...(yield* pendingDetachedAwaitedTasks(context.nativeThreadId, context)),
                  ...(context.nativeThreadId === (yield* Ref.get(activeSessionId))
                    ? pendingAgentBackgroundTerminals(context.nativeThreadId)
                    : []),
                ]
              : [];
          const hadPendingBackgroundTasks =
            (context.input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0 ||
            (previousProviderThread?.pendingBackgroundTasks?.length ?? 0) > 0;
          const updatedProviderThread: OrchestrationV2ProviderThread = {
            ...context.input.providerThread,
            providerSessionId: input.providerSessionId,
            status: threadDisposition === "broken" ? "error" : "active",
            lastRunOrdinal: context.input.runOrdinal,
            firstRunOrdinal:
              context.input.providerThread.firstRunOrdinal ?? context.input.runOrdinal,
            contextUsage: context.contextUsage,
            nativeMetadata: context.nativeMetadata,
            ...(pendingBackgroundTasks.length > 0 || hadPendingBackgroundTasks
              ? { pendingBackgroundTasks }
              : {}),
            ...(goalEnded ? { goal: null } : {}),
            updatedAt: now,
          };
          yield* Ref.update(providerThreadByNativeSessionId, (current) =>
            new Map(current).set(context.nativeThreadId, updatedProviderThread),
          );
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver,
            providerThread: updatedProviderThread,
          });
          const rootSessionId = yield* Ref.get(activeSessionId);
          const childTurnsContinue =
            settledStatus === "failed" &&
            (options?.childTurnsContinue === true ||
              (followsAgentWorkState &&
                rootSessionId !== null &&
                hasWorkingDescendant(rootSessionId)));
          const terminalFailureItemId =
            settledStatus === "failed" ? failureItemId(context) : undefined;
          const promptDropped =
            options?.promptDropped === true ||
            ((settledStatus === "interrupted" || settledStatus === "cancelled") &&
              context.promptSentAt === null);
          yield* emitProviderEvent(
            settledStatus === "failed"
              ? {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: context.input.providerThread.id,
                  providerTurnId: context.providerTurnId,
                  runOrdinal: context.input.runOrdinal,
                  failureItemOrdinal: yield* resolveItemOrdinal(context, failureItemKey(context)),
                  ...(terminalFailureItemId === undefined
                    ? {}
                    : { failureItemId: terminalFailureItemId }),
                  status: settledStatus,
                  ...(childTurnsContinue ? { childTurnsContinue: true } : {}),
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                  ...(options?.priorNetworkRetries === undefined
                    ? {}
                    : { priorNetworkRetries: options.priorNetworkRetries }),
                  ...(options?.recoveryBlocked === true ? { recoveryBlocked: true as const } : {}),
                  failure: failure ?? makeProviderFailure({ class: "provider_error" }),
                  ...(context.providerRetry === undefined
                    ? {}
                    : {
                        retry: context.providerRetry.retry,
                        retryStartedAt: context.providerRetry.startedAt,
                      }),
                  threadDisposition,
                }
              : {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: context.input.providerThread.id,
                  providerTurnId: context.providerTurnId,
                  runOrdinal: context.input.runOrdinal,
                  status: settledStatus,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                  failure: null,
                  threadDisposition,
                },
          );
          context.terminalEmitted = true;
          const subagentsRequiringCarryover = [...context.subagents.values()].filter(
            acpSubagentHasPendingBackgroundWork,
          );
          // A Stop can quarantine the run while a timer finishes it; what it cleared stays gone.
          const stoppedMidFinish = !directStopQuarantine && (yield* Ref.get(stoppedRunQuarantine));
          const handsOffWork = !directStopQuarantine && !stoppedMidFinish;
          const carryoverSessionId = yield* Ref.get(activeSessionId);
          const carryover: AcpCarryoverSubagents | null =
            subagentsRequiringCarryover.length > 0 && carryoverSessionId !== null
              ? {
                  sessionId: carryoverSessionId,
                  projectsLateUpdates: settledStatus === "completed" || childTurnsContinue,
                  subagents: subagentsRequiringCarryover,
                }
              : null;
          if (handsOffWork) {
            if (carryover !== null) yield* Ref.set(carryoverSubagents, carryover);
            if (settledStatus === "completed" || childTurnsContinue) {
              yield* detachBackgroundCommands(context);
            }
          } else if (stoppedMidFinish && carryover !== null) {
            yield* Effect.forEach(carryover.subagents, stopSubagentTranscriptFollower, {
              discard: true,
            });
            yield* terminalizeCarryoverSubagents(carryover);
          }
          yield* Ref.set(activeTurn, null);
          yield* reportRuntimeGone;
          // An agent that exited mid-finish found this turn finalized and nothing handed off yet.
          if (context.finalizedAtRuntimeExit !== runtimeExits) {
            yield* clearTerminatedBackgroundWork(true);
          }
          steerInjections.clear();
          if (
            postSettleContinuationEnabled &&
            settledStatus === "completed" &&
            handsOffWork &&
            (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
            (yield* Ref.get(wakeBuffer)).some((notification) =>
              acpPostSettleContinuationOfferEvidence(notification, flavor),
            )
          ) {
            const sessionId = yield* Ref.get(activeSessionId);
            if (sessionId !== null) {
              yield* offerContinuationRun(sessionId);
            }
          }
          if (settledStatus !== "completed") {
            yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
          }
          yield* Deferred.succeed(context.completed, undefined).pipe(Effect.ignore);
        });

        const finalizeTurn = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "completed" | "interrupted" | "failed" | "cancelled",
          failure?: OrchestrationV2ProviderFailure,
          options?: AcpFinalizeOptions,
        ): Effect.fn.Return<void> {
          const settledStatus = claimTurnFinalization(context, status);
          if (settledStatus === undefined) return;
          yield* finishClaimedTurn(context, settledStatus, failure, options);
        });

        // Confirm the hung child process is dead before emitting `provider_unresponsive`.
        // Run teardown in detached fibers so stalled uninterruptible finalizers cannot
        // outlast the timeout and pin `runtimeTransitionPermit`.
        const teardownRuntimeForInactivity = Effect.fn("AcpAdapter.teardownRuntimeForInactivity")(
          function* (context: ActiveAcpTurn) {
            const nowWallMillis = Clock.currentTimeMillis.pipe(
              Effect.provideService(Clock.Clock, wallClock),
            );
            const teardownTimeoutMs =
              options.testHooks?.inactivityTeardownTimeoutMillis ??
              ACP_INACTIVITY_TEARDOWN_TIMEOUT_MS;
            const teardownDeadline = (yield* nowWallMillis) + teardownTimeoutMs;
            const awaitBoundedTeardown = Effect.fn("AcpAdapter.awaitBoundedTeardown")(function* <
              A,
              E,
            >(effect: Effect.Effect<A, E>, remainingMillis: number) {
              const settled = yield* Deferred.make<Exit.Exit<A, E>>();
              const fiber = yield* effect.pipe(
                Effect.exit,
                Effect.flatMap((exit) => Deferred.succeed(settled, exit)),
                Effect.asVoid,
                Effect.forkDetach({ startImmediately: true }),
              );
              if (yield* Deferred.isDone(settled)) {
                return Option.some(yield* Deferred.await(settled));
              }
              if (remainingMillis <= 0) {
                yield* Fiber.interrupt(fiber).pipe(Effect.forkDetach, Effect.asVoid);
                return Option.none<Exit.Exit<A, E>>();
              }
              const result = yield* Deferred.await(settled).pipe(
                Effect.timeoutOption(Duration.millis(remainingMillis)),
                Effect.provideService(Clock.Clock, wallClock),
              );
              if (Option.isNone(result)) {
                yield* Fiber.interrupt(fiber).pipe(Effect.forkDetach, Effect.asVoid);
              }
              return result;
            });
            let processConfirmedDead = true;
            let teardownTimedOut = false;
            if (runtime.terminateProcessGroup !== undefined) {
              const teardownResult = yield* awaitBoundedTeardown(
                runtime.terminateProcessGroup,
                teardownDeadline - (yield* nowWallMillis),
              );
              if (Option.isNone(teardownResult)) {
                processConfirmedDead = false;
                teardownTimedOut = true;
                yield* Effect.logWarning("orchestration-v2.acp-inactivity-teardown-failed", {
                  driver,
                  providerSessionId: input.providerSessionId,
                  providerTurnId: context.providerTurnId,
                  cause: "timeout",
                });
              } else if (Exit.isFailure(teardownResult.value)) {
                processConfirmedDead = false;
                yield* Effect.logWarning("orchestration-v2.acp-inactivity-teardown-failed", {
                  driver,
                  providerSessionId: input.providerSessionId,
                  providerTurnId: context.providerTurnId,
                  cause: Cause.squash(teardownResult.value.cause),
                });
              }
            }
            const scopeToClose = runtimeScope;
            if (scopeToClose !== undefined) {
              runtimeScope = undefined;
              if (teardownTimedOut) {
                yield* Scope.close(scopeToClose, Exit.void).pipe(
                  Effect.ignore,
                  Effect.forkDetach,
                  Effect.asVoid,
                );
              } else {
                const closeResult = yield* awaitBoundedTeardown(
                  Scope.close(scopeToClose, Exit.void),
                  teardownDeadline - (yield* nowWallMillis),
                );
                if (Option.isNone(closeResult)) {
                  processConfirmedDead = false;
                  yield* Effect.logWarning("orchestration-v2.acp-inactivity-scope-close-failed", {
                    driver,
                    providerSessionId: input.providerSessionId,
                    providerTurnId: context.providerTurnId,
                    cause: "timeout",
                  });
                } else if (Exit.isFailure(closeResult.value)) {
                  processConfirmedDead = false;
                  yield* Effect.logWarning("orchestration-v2.acp-inactivity-scope-close-failed", {
                    driver,
                    providerSessionId: input.providerSessionId,
                    providerTurnId: context.providerTurnId,
                    cause: Cause.squash(closeResult.value.cause),
                  });
                }
              }
            } else if (runtime.terminateProcessGroup === undefined) {
              processConfirmedDead = false;
            }
            return processConfirmedDead;
          },
        );

        scheduleDeferredFinalize = Effect.fn("scheduleDeferredFinalize")(function* (context) {
          if (!defersFinalizeForBackgroundWork) return;
          if (
            !context.promptSettled ||
            context.finalized ||
            context.interrupted ||
            context.outcomeResumeFiber !== undefined
          ) {
            return;
          }
          if (hasDeferredBackgroundWork(context)) {
            context.deferredQuietWaitStartedAt = null;
            return;
          }
          context.backgroundFinalizeGeneration += 1;
          const generation = context.backgroundFinalizeGeneration;
          const replyOpen = context.replyOpen;
          const nowAtSchedule = yield* Clock.currentTimeMillis;
          if (replyOpen && context.deferredQuietWaitStartedAt === null) {
            context.deferredQuietWaitStartedAt = nowAtSchedule;
          }
          const deferredQuietCapMillis =
            flavor.hasPendingReply !== undefined ? promptInactivityTimeoutMillis : undefined;
          const openReplyLimitMillis = Duration.toMillis(ACP_OPEN_REPLY_QUIET_LIMIT);
          const debounce: Duration.Input = (() => {
            if (!replyOpen) {
              if (
                deferredQuietCapMillis === undefined ||
                context.deferredQuietWaitStartedAt === null
              ) {
                return ACP_DEFERRED_FINALIZE_DEBOUNCE;
              }
              const remaining =
                context.deferredQuietWaitStartedAt + deferredQuietCapMillis - nowAtSchedule;
              return remaining >= Duration.toMillis(ACP_DEFERRED_FINALIZE_DEBOUNCE)
                ? ACP_DEFERRED_FINALIZE_DEBOUNCE
                : Duration.millis(Math.max(1, remaining));
            }
            if (deferredQuietCapMillis === undefined) return ACP_OPEN_REPLY_QUIET_LIMIT;
            const waitOrigin = context.deferredQuietWaitStartedAt ?? nowAtSchedule;
            const remaining = waitOrigin + deferredQuietCapMillis - nowAtSchedule;
            return remaining >= openReplyLimitMillis
              ? ACP_OPEN_REPLY_QUIET_LIMIT
              : Duration.millis(Math.max(1, remaining));
          })();
          const debounceMillis = Duration.toMillis(debounce);
          yield* Effect.gen(function* () {
            yield* Effect.sleep(debounce);
            if (hasDeferredBackgroundWork(context)) {
              context.deferredQuietWaitStartedAt = null;
              return;
            }
            const stillCurrent = () =>
              !context.finalized &&
              !context.interrupted &&
              context.outcomeResumeFiber === undefined &&
              context.backgroundFinalizeGeneration === generation &&
              !hasDeferredBackgroundWork(context);
            if (!stillCurrent()) return;
            // Host sleep is not agent silence; reset the quiet-wait clock on wake overrun.
            // Only read the clock when an open quiet wait is actually being tracked so plain 3s
            // finalization does not introduce an extra clock read ahead of claimTurnFinalization.
            if (replyOpen || context.deferredQuietWaitStartedAt !== null) {
              const wokeAt = yield* Clock.currentTimeMillis;
              if (wokeAt - nowAtSchedule > debounceMillis + ACP_HOST_SLEEP_TOLERANCE_MILLIS) {
                yield* runtimeCallbackPermit.withPermit(
                  Effect.gen(function* () {
                    if (!stillCurrent()) return;
                    context.deferredQuietWaitStartedAt = wokeAt;
                    if (replyOpen) {
                      yield* scheduleDeferredFinalize(context);
                    }
                  }),
                );
                if (replyOpen) return;
              }
            }
            const isCancelledPermission = () =>
              flavor.abortsTurnOnPermissionDeny === true &&
              context.cancelledPermissionInPrompt !== null &&
              context.promptSequence <= context.cancelledPermissionInPrompt;
            const activeDeniedAbort = () =>
              flavor.abortsTurnOnPermissionDeny === true &&
              context.deniedPermissionInPrompt !== null &&
              context.promptSequence <= context.deniedPermissionInPrompt.promptSequence
                ? context.deniedPermissionInPrompt
                : null;
            const compactTurn = isCompactCommand(context.input.message);
            const hasPermissionAbort = isCancelledPermission() || activeDeniedAbort() !== null;
            const shouldProbePendingReply =
              flavor.hasPendingReply !== undefined &&
              (!replyOpen ||
                (deferredQuietCapMillis !== undefined && !compactTurn && !hasPermissionAbort));
            const probedBetweenSteps =
              !compactTurn &&
              !hasPermissionAbort &&
              (replyOpen || !context.lastReplyEndedWithoutToolCall);
            const retryUnavailablePendingProbe = replyOpen && deferredQuietCapMillis !== undefined;
            let pendingReply = shouldProbePendingReply
              ? yield* flavor.hasPendingReply!(context.nativeThreadId, probedBetweenSteps).pipe(
                  Effect.timeoutOption(PROMPT_OUTCOME_CHECK_TIMEOUT),
                  Effect.map((result) =>
                    Option.match(result, {
                      onNone: () => retryUnavailablePendingProbe,
                      onSome: (value) => value ?? retryUnavailablePendingProbe,
                    }),
                  ),
                )
              : false;
            let laggedCompaction: { readonly compactionId: string } | undefined;
            if (pendingReply && !replyOpen && probedBetweenSteps && flavor.readPendingCompaction) {
              const trailingCompaction = yield* flavor
                .readPendingCompaction(context.nativeThreadId)
                .pipe(
                  Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                  Effect.orElseSucceed(() => undefined),
                );
              if (trailingCompaction !== undefined) {
                const key = `${context.nativeThreadId}\u0000${trailingCompaction.compactionId}`;
                if ((yield* Ref.get(completedCompactionIds)).has(key)) {
                  if (context.lastUsageHadModelOutputWithoutToolCall) {
                    // Already processed before the reply that just ended; keep waiting only for a wake.
                    pendingReply = yield* flavor.hasPendingReply!(
                      context.nativeThreadId,
                      false,
                    ).pipe(
                      Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                      Effect.map((value) => value === true),
                      Effect.orElseSucceed(() => false),
                    );
                  }
                } else {
                  laggedCompaction = trailingCompaction;
                }
              }
            }
            // Decided under the callback permit, so an update or agent exit in progress settles
            // first; finished outside it, so updates in the finalization window still land.
            const deferredOutcome = yield* runtimeCallbackPermit.withPermit(
              Effect.gen(function* () {
                if (!stillCurrent()) return undefined;
                const permissionAbortNow = isCancelledPermission() || activeDeniedAbort() !== null;
                if (pendingReply && !(probedBetweenSteps && permissionAbortNow)) {
                  if (!replyOpen) {
                    if (laggedCompaction !== undefined) {
                      yield* markSessionCompacted(
                        context.nativeThreadId,
                        laggedCompaction.compactionId,
                      );
                    }
                    const now = yield* Clock.currentTimeMillis;
                    if (
                      deferredQuietCapMillis !== undefined &&
                      context.deferredQuietWaitStartedAt !== null &&
                      now - context.deferredQuietWaitStartedAt >= deferredQuietCapMillis
                    ) {
                      return { _tag: "inactivityCap" as const } as const;
                    }
                    context.replyOpen = true;
                    context.deferredQuietWaitStartedAt ??= now;
                    context.steerBoundary?.onReplyResumed?.();
                    yield* scheduleDeferredFinalize(context);
                    return undefined;
                  }
                  const now = yield* Clock.currentTimeMillis;
                  const waitOrigin = context.deferredQuietWaitStartedAt ?? now;
                  if (
                    deferredQuietCapMillis !== undefined &&
                    now - waitOrigin < deferredQuietCapMillis
                  ) {
                    yield* scheduleDeferredFinalize(context);
                    return undefined;
                  }
                  return { _tag: "inactivityCap" as const } as const;
                }
                const cancelledPermission = isCancelledPermission();
                if (cancelledPermission) {
                  context.cancelledPermissionInPrompt = null;
                  context.deniedPermissionInPrompt = null;
                  const claimedStatus = claimTurnFinalization(context, "cancelled");
                  return claimedStatus === undefined
                    ? undefined
                    : ({
                        _tag: "finalize" as const,
                        status: claimedStatus,
                        failure: undefined,
                        options: undefined,
                      } as const);
                }
                const deniedAbort = activeDeniedAbort();
                if (deniedAbort !== null) {
                  context.deniedPermissionInPrompt = null;
                  const failure = makeProviderFailure({
                    class: "permission_error",
                    message: `${flavor.runtimeHarness ?? "The agent"} stopped this turn after a tool permission was denied.`,
                    code: ACP_PERMISSION_DENIED_TURN_ABORT_CODE,
                    retryable: false,
                  });
                  if (
                    steersWithPrompt &&
                    context.permissionDenyResumes < ACP_PERMISSION_DENIED_MAX_RESUMES
                  ) {
                    const attempt = context.permissionDenyResumes + 1;
                    const resumeSequence = context.promptSequence;
                    context.permissionDenyResumes = attempt;
                    context.promptSettled = false;
                    context.backgroundFinalizeGeneration += 1;
                    const callbackGeneration = yield* Ref.get(runtimeCallbackGeneration);
                    yield* reportProviderRetry({
                      sessionId: context.nativeThreadId,
                      failure,
                      attempt,
                      maxAttempts: ACP_PERMISSION_DENIED_MAX_RESUMES,
                      retryDelayMs: null,
                    });
                    yield* cancelOutcomeResume(context);
                    context.outcomeResumeFiber = yield* Effect.gen(function* () {
                      const ready = yield* runRuntimeCallbackAtGeneration(
                        callbackGeneration,
                        Effect.sync(() => {
                          if (
                            context.finalized ||
                            context.interrupted ||
                            context.promptSequence !== resumeSequence
                          ) {
                            if (context.promptSequence === resumeSequence) {
                              context.outcomeResumeFiber = undefined;
                            }
                            return false;
                          }
                          return true;
                        }),
                      );
                      if (!Option.contains(ready, true)) return;
                      yield* steerWithPrompt(
                        {
                          threadId: context.input.threadId,
                          runId: context.input.runId,
                          providerThread: context.input.providerThread,
                          providerTurnId: context.providerTurnId,
                          message: {
                            ...context.input.message,
                            text: acpPermissionDeniedResumePrompt(deniedAbort.source),
                            attachments: [],
                          },
                        },
                        false,
                        resumeSequence,
                      ).pipe(
                        Effect.catchCause(() =>
                          runRuntimeCallbackAtGeneration(
                            callbackGeneration,
                            Effect.gen(function* () {
                              if (
                                context.finalized ||
                                context.interrupted ||
                                context.promptSequence !== resumeSequence
                              ) {
                                return;
                              }
                              context.outcomeResumeFiber = undefined;
                              yield* requireRuntimeRestart;
                              yield* terminalizeOpenForegroundTools(context, "failed");
                              yield* finalizeTurn(context, "failed", failure, {
                                childTurnsContinue: hasSurvivingBackgroundWork(context),
                                threadDisposition: "reusable",
                              });
                            }),
                          ),
                        ),
                      );
                    }).pipe(Effect.asVoid, Effect.forkIn(sessionScope, { startImmediately: true }));
                    return undefined;
                  }
                  yield* requireRuntimeRestart;
                  yield* terminalizeOpenForegroundTools(context, "failed");
                  const claimedStatus = claimTurnFinalization(context, "failed");
                  return claimedStatus === undefined
                    ? undefined
                    : ({
                        _tag: "finalize" as const,
                        status: claimedStatus,
                        failure,
                        options: {
                          childTurnsContinue: hasSurvivingBackgroundWork(context),
                          threadDisposition: "reusable" as const,
                        },
                      } as const);
                }
                const claimedStatus = claimTurnFinalization(
                  context,
                  context.promptSettledStatus ?? "completed",
                );
                return claimedStatus === undefined
                  ? undefined
                  : ({
                      _tag: "finalize" as const,
                      status: claimedStatus,
                      failure: undefined,
                      options: undefined,
                    } as const);
              }),
            );
            if (deferredOutcome === undefined) return;
            if (deferredOutcome._tag === "inactivityCap") {
              yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  const capMillis = deferredQuietCapMillis ?? openReplyLimitMillis;
                  const callbackGeneration = yield* Ref.get(runtimeCallbackGeneration);
                  const retired = yield* runRuntimeCallbackAtGeneration(
                    callbackGeneration,
                    Effect.gen(function* () {
                      const nowAtRetire = yield* Clock.currentTimeMillis;
                      if (
                        !stillCurrent() ||
                        context.deferredQuietWaitStartedAt === null ||
                        nowAtRetire - context.deferredQuietWaitStartedAt < capMillis
                      ) {
                        return false;
                      }
                      openAgentRequests.clear();
                      yield* quarantineNativeTransportAtGeneration(callbackGeneration);
                      yield* advanceRuntimeCallbackGeneration;
                      yield* requireRuntimeRestart;
                      yield* terminalizeOpenForegroundTools(context, "failed");
                      yield* clearTerminatedBackgroundWork(true);
                      return true;
                    }),
                  );
                  if (!Option.contains(retired, true)) return;
                  const minutes = Math.max(1, Math.round(capMillis / 60_000));
                  yield* Effect.logWarning("orchestration-v2.acp-deferred-reply-inactive", {
                    driver,
                    providerSessionId: input.providerSessionId,
                    providerTurnId: context.providerTurnId,
                    timeoutMillis: capMillis,
                  });
                  const processConfirmedDead = yield* teardownRuntimeForInactivity(context);
                  const inactivityMessage = `${flavor.runtimeHarness ?? driver} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so Onicode stopped the turn and restarted the agent. Send a message to continue.`;
                  const teardownFailedMessage = `${flavor.runtimeHarness ?? driver} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, and Onicode could not confirm that the agent process stopped. Send a message to retry once it exits.`;
                  const failure = processConfirmedDead
                    ? makeProviderFailure({
                        class: "transport_error",
                        code: "provider_unresponsive",
                        retryable: true,
                        message: inactivityMessage,
                      })
                    : makeProviderFailure({
                        class: "provider_error",
                        code: "acp_teardown_failed",
                        retryable: false,
                        message: teardownFailedMessage,
                      });
                  yield* finalizeTurn(context, "failed", failure, {
                    childTurnsContinue: false,
                    threadDisposition: "reusable",
                    ...(processConfirmedDead ? {} : { recoveryBlocked: true }),
                  });
                }),
              );
              return;
            }
            yield* finishClaimedTurn(
              context,
              deferredOutcome.status,
              deferredOutcome.failure,
              deferredOutcome.options,
            );
          }).pipe(Effect.forkIn(sessionScope, { startImmediately: true }), Effect.asVoid);
          yield* options.testHooks?.onDeferredFinalizeScheduled?.(debounce) ?? Effect.void;
        });

        let detachedAwaitedExpiryToken = 0;
        let activeDetachedAwaitedExpiryToken: number | null = null;
        const ensureDetachedAwaitedHoldExpiry = Effect.fn(
          "AcpAdapter.ensureDetachedAwaitedHoldExpiry",
        )(function* () {
          const hold = flavor.postSettleCommandHold;
          if (hold === undefined || activeDetachedAwaitedExpiryToken !== null) return;
          const timeoutMillis = Duration.toMillis(hold.timeout);
          const token = ++detachedAwaitedExpiryToken;
          activeDetachedAwaitedExpiryToken = token;
          const lookupCommandOwner = (
            toolCallId: string,
            detached: ReadonlyMap<string, ActiveAcpTurn>,
            active: ActiveAcpTurn | null,
          ): { readonly owner: ActiveAcpTurn; readonly tool: AcpToolCallState } | undefined => {
            const owner =
              detached.get(toolCallId) ??
              (active?.tools.has(toolCallId) === true ? active : undefined);
            if (owner === undefined) return undefined;
            const tool = owner.tools.get(toolCallId);
            if (tool === undefined || !hold.isCommand(tool)) return undefined;
            return { owner, tool };
          };
          yield* Effect.gen(function* () {
            while (true) {
              const nextExpiry = yield* Effect.sync(() => {
                const current = Ref.getUnsafe(detachedAwaitedToolIds);
                const detached = Ref.getUnsafe(detachedUnawaitedTools);
                const active = Ref.getUnsafe(activeTurn);
                let earliest = Number.POSITIVE_INFINITY;
                for (const [toolCallId, lastProgressAt] of current) {
                  if (lookupCommandOwner(toolCallId, detached, active) === undefined) continue;
                  earliest = Math.min(earliest, lastProgressAt + timeoutMillis);
                }
                if (!Number.isFinite(earliest)) {
                  if (activeDetachedAwaitedExpiryToken === token) {
                    activeDetachedAwaitedExpiryToken = null;
                  }
                  return null;
                }
                return earliest;
              });
              if (nextExpiry === null) return;
              const now = yield* Clock.currentTimeMillis;
              const remaining = nextExpiry - now;
              if (remaining > 0) {
                yield* Effect.sleep(Duration.millis(remaining));
                continue;
              }
              yield* runtimeCallbackPermit.withPermit(
                Effect.gen(function* () {
                  const currentNow = yield* Clock.currentTimeMillis;
                  const currentAwaited = yield* Ref.get(detachedAwaitedToolIds);
                  if (currentAwaited.size === 0) return;
                  const active = yield* Ref.get(activeTurn);
                  const detached = yield* Ref.get(detachedUnawaitedTools);
                  const expired: Array<{
                    readonly toolCallId: string;
                    readonly owner: ActiveAcpTurn;
                    readonly tool: AcpToolCallState;
                  }> = [];
                  for (const [toolCallId, lastProgressAt] of currentAwaited) {
                    if (currentNow - lastProgressAt < timeoutMillis) continue;
                    const entry = lookupCommandOwner(toolCallId, detached, active);
                    if (entry === undefined) continue;
                    expired.push({ toolCallId, owner: entry.owner, tool: entry.tool });
                  }
                  if (expired.length === 0) return;
                  const expiredIds = expired.map((entry) => entry.toolCallId);
                  yield* Ref.update(detachedAwaitedToolIds, (current) => {
                    let next: Map<string, number> | null = null;
                    for (const toolCallId of expiredIds) {
                      const recorded = current.get(toolCallId);
                      if (recorded === undefined || currentNow - recorded < timeoutMillis) {
                        continue;
                      }
                      if (next === null) next = new Map(current);
                      next.delete(toolCallId);
                    }
                    return next ?? current;
                  });
                  const affectedSessions = new Set<string>();
                  for (const { toolCallId, owner, tool } of expired) {
                    affectedSessions.add(owner.nativeThreadId);
                    owner.unawaitedToolCallIds.delete(toolCallId);
                    const status = toolStatus(tool.status);
                    if (status === "pending" || status === "running") {
                      yield* emitTool(owner, { ...tool, status: "completed" }, "completed");
                    }
                  }
                  yield* Ref.update(detachedUnawaitedTools, (current) => {
                    const next = new Map(current);
                    const ended = [...next].filter(([toolCallId, turn]) => {
                      const tool = turn.tools.get(toolCallId);
                      const status = tool === undefined ? "completed" : toolStatus(tool.status);
                      return status !== "pending" && status !== "running";
                    });
                    for (const [toolCallId] of ended.slice(
                      0,
                      -endedDetachedBackgroundCommandLimit,
                    )) {
                      next.delete(toolCallId);
                    }
                    return next;
                  });
                  yield* Ref.update(expiredDetachedToolIds, (current) => {
                    const next = new Set(current);
                    for (const toolCallId of expiredIds) next.add(toolCallId);
                    while (next.size > endedBackgroundTaskIdLimit) {
                      const oldest = next.values().next().value;
                      if (oldest === undefined) break;
                      next.delete(oldest);
                    }
                    return next;
                  });
                  for (const nativeSessionId of affectedSessions) {
                    yield* publishPendingDetachedTasks(
                      nativeSessionId,
                      active !== null && active.nativeThreadId === nativeSessionId ? active : null,
                    );
                  }
                }),
              );
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (activeDetachedAwaitedExpiryToken === token) {
                  activeDetachedAwaitedExpiryToken = null;
                }
              }),
            ),
            Effect.forkIn(sessionScope),
            Effect.asVoid,
          );
        });

        const schedulePostSettleHoldExpiry = Effect.fn("AcpAdapter.schedulePostSettleHoldExpiry")(
          function* (context: ActiveAcpTurn) {
            const hold = flavor.postSettleCommandHold;
            if (hold === undefined) return;
            if (!context.promptSettled || context.finalized) return;
            const timeoutMillis = Duration.toMillis(hold.timeout);
            const isRunningCommand = (tool: AcpToolCallState) =>
              toolStatus(tool.status) === "running" && hold.isCommand(tool);
            let quietSince = yield* Clock.currentTimeMillis;
            // Armed even without a command yet: a pending reply can still start one.
            yield* Effect.gen(function* () {
              // An interrupted turn is finalized by its interrupt, after the Stop quarantines it.
              while (!context.finalized && !context.interrupted) {
                quietSince = Math.max(quietSince, context.lastProgressAt);
                const now = yield* Clock.currentTimeMillis;
                const remaining = quietSince + timeoutMillis - now;
                if (remaining > 0) {
                  yield* Effect.sleep(Duration.millis(remaining));
                  continue;
                }
                // Decided under the callback permit, so an agent exit that fails this turn goes
                // first and progress noted while this waited restarts the quiet window; finished
                // outside it, so updates in the finalization window still land.
                const outcome = yield* runtimeCallbackPermit.withPermit(
                  Effect.sync(() => {
                    if (context.interrupted) return { _tag: "ended", claimed: undefined } as const;
                    if (context.lastProgressAt > quietSince) return { _tag: "progressed" } as const;
                    if (
                      !context.finalized &&
                      (!context.tools.values().some(isRunningCommand) ||
                        hasDeferredBackgroundWork(context, isRunningCommand))
                    )
                      return { _tag: "held" } as const;
                    return {
                      _tag: "ended",
                      claimed: claimTurnFinalization(
                        context,
                        context.promptSettledStatus ?? "completed",
                      ),
                    } as const;
                  }),
                );
                if (outcome._tag === "ended") {
                  if (outcome.claimed !== undefined) {
                    yield* finishClaimedTurn(context, outcome.claimed);
                  }
                  return;
                }
                // Something else still holds the turn; count silence again once it clears.
                if (outcome._tag === "held") quietSince = now;
              }
            }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
          },
        );

        const promptInactivityPaused = Effect.fn("AcpAdapter.promptInactivityPaused")(function* (
          context: ActiveAcpTurn,
          ignoreTool?: (tool: AcpToolCallState) => boolean,
        ) {
          if (openAgentRequests.size > 0) return true;
          if ((yield* Ref.get(pendingRuntimeRequests)).size > 0) return true;
          for (const tool of context.tools.values()) {
            if (!isForegroundToolState(context, tool)) continue;
            if (ignoreTool?.(tool) === true) continue;
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running" || status === "waiting") return true;
          }
          for (const subagent of context.subagents.values()) {
            if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return true;
          }
          return false;
        });

        const canDetachOpenPromptCommands =
          flavor.postSettleCommandHold !== undefined && steersWithPrompt;
        const ignoreDetachableCommand = canDetachOpenPromptCommands
          ? isDetachableOpenPromptCommand
          : undefined;

        // agy can answer a steer in one reply, with no step boundary that releases it.
        const pendingPromptSteersSent = (context: ActiveAcpTurn) =>
          context.pendingPromptSteers.every(
            (steer) =>
              steer.attemptDispatched !== null && Deferred.isDoneUnsafe(steer.attemptDispatched),
          );

        const expectedRetiredTurnUserInputs = (context: ActiveAcpTurn): number | undefined => {
          const maxPendingOrdinal = context.pendingPromptSteers.reduce(
            (max, steer) => Math.max(max, steer.expectedUserInputOrdinal),
            0,
          );
          const expectedSteers = Math.max(context.sentSteerUserInputCount, maxPendingOrdinal);
          if (expectedSteers === 0 && context.pendingPromptSteers.length === 0) return undefined;
          return Math.max(
            1,
            context.expectedInitialUserInputs + expectedSteers - context.absentPromptUserInputs,
          );
        };

        const retireFinishedSilentPrompt = Effect.fn("AcpAdapter.retireFinishedSilentPrompt")(
          function* (
            context: ActiveAcpTurn,
            runtimeGeneration: number,
            verifyGeneration: number,
            dispatched: Deferred.Deferred<void, never>,
            activitySeq: number,
            backgroundActivity: AcpPromptBackgroundActivity | undefined,
          ) {
            const retired = yield* runRuntimeCallbackAtGeneration(
              runtimeGeneration,
              Effect.gen(function* () {
                const stillCurrent = () =>
                  !context.finalized &&
                  !context.interrupted &&
                  !context.promptSettled &&
                  !context.replyOpen &&
                  context.unsettledReplyVerifyGeneration === verifyGeneration &&
                  promptActivitySeq === activitySeq &&
                  context.promptDispatched === dispatched &&
                  pendingPromptSteersSent(context);
                if (!stillCurrent()) return "skipped" as const;
                if ((yield* Ref.get(activeTurn)) !== context) return "skipped" as const;
                if (!(yield* Deferred.isDone(context.promptDispatched))) return "skipped" as const;
                if (yield* Deferred.isDone(context.promptWireSettled)) return "skipped" as const;
                const checkPromptOutcome = context.inactivityOutcomeCheck;
                if (checkPromptOutcome === undefined) return "skipped" as const;
                yield* reconcileOutlivingSubagents(context);
                if (!stillCurrent()) return "skipped" as const;
                if (hasDeferredBackgroundWork(context, ignoreDetachableCommand)) {
                  return "skipped" as const;
                }
                if (yield* promptInactivityPaused(context, ignoreDetachableCommand)) {
                  return "skipped" as const;
                }
                const expectedTurnUserInputs = expectedRetiredTurnUserInputs(context);
                const recorded = yield* checkPromptOutcome(
                  { stopReason: "end_turn" },
                  {
                    retired: true,
                    ...(expectedTurnUserInputs === undefined ? {} : { expectedTurnUserInputs }),
                  },
                ).pipe(
                  Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                  Effect.catchCause((cause) =>
                    Effect.logError("failed to check an unsettled ACP prompt's outcome", {
                      driver,
                      cause,
                    }).pipe(Effect.as(undefined)),
                  ),
                );
                if (!stillCurrent() || recorded !== "completed") return "skipped" as const;
                // Bounded: Stop waits on this permit. A slow probe keeps the turn open.
                const pendingReply =
                  flavor.hasPendingReply === undefined
                    ? false
                    : yield* flavor.hasPendingReply(context.nativeThreadId, false).pipe(
                        Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                        Effect.map((value) => value ?? true),
                        Effect.orElseSucceed(() => true),
                      );
                if (pendingReply) return "skipped" as const;
                // A native response or agent request can land during the reads above.
                if (!stillCurrent() || (yield* Deferred.isDone(context.promptWireSettled))) {
                  return "skipped" as const;
                }
                if (yield* promptInactivityPaused(context, ignoreDetachableCommand)) {
                  return "skipped" as const;
                }
                // Settling or recycling would drop or kill active native swarm work; the inactivity watchdog keeps tracking it.
                if (backgroundActivity !== undefined) return "skipped" as const;
                const detachableCommands = canDetachOpenPromptCommands
                  ? [...context.tools.values()].filter(isDetachableOpenPromptCommand)
                  : [];
                const hasPriorDetachedCommands =
                  canDetachOpenPromptCommands &&
                  (yield* hasRunningDetachedOutlivingCommands(context.nativeThreadId));
                if (detachableCommands.length > 0 || hasPriorDetachedCommands) {
                  context.unsettledReplyVerifyFiber = undefined;
                  if (detachableCommands.length > 0) {
                    const newlyAwaited: Array<string> = [];
                    for (const tool of detachableCommands) {
                      if (!context.unawaitedToolCallIds.has(tool.toolCallId)) {
                        newlyAwaited.push(tool.toolCallId);
                        context.unawaitedToolCallIds.add(tool.toolCallId);
                      }
                    }
                    if (newlyAwaited.length > 0) {
                      const detachedAt = yield* Clock.currentTimeMillis;
                      yield* Ref.update(detachedAwaitedToolIds, (current) => {
                        const next = new Map(current);
                        for (const toolCallId of newlyAwaited) next.set(toolCallId, detachedAt);
                        return next;
                      });
                    }
                  }
                  // Keep agy and its running commands alive; releasing foregroundIdle lets
                  // queued turns send a new prompt without cancelling background work.
                  yield* Deferred.succeed(context.foregroundIdle, undefined);
                  yield* finalizeTurn(context, "completed");
                  for (const entry of pendingWirePrompts) {
                    if (entry.turn === context) {
                      entry.detachedForCommandHold = true;
                    }
                  }
                  if ((yield* Ref.get(detachedAwaitedToolIds)).size > 0) {
                    yield* ensureDetachedAwaitedHoldExpiry();
                  }
                  return "detached" as const;
                }
                context.unsettledReplyVerifyFiber = undefined;
                openAgentRequests.clear();
                yield* quarantineNativeTransportAtGeneration(runtimeGeneration);
                yield* advanceRuntimeCallbackGeneration;
                yield* requireRuntimeRestart;
                yield* clearTerminatedBackgroundWork(true);
                yield* finalizeTurn(context, "completed");
                return "recycled" as const;
              }),
            );
            if (Option.contains(retired, "detached")) {
              yield* Effect.logInfo("orchestration-v2.acp-prompt-detached-background-commands", {
                driver,
                providerSessionId: input.providerSessionId,
                providerTurnId: context.providerTurnId,
              });
              return;
            }
            if (!Option.contains(retired, "recycled")) return;
            yield* Effect.logWarning("orchestration-v2.acp-prompt-settled-after-usage", {
              driver,
              providerSessionId: input.providerSessionId,
              providerTurnId: context.providerTurnId,
            });
            if (runtimeScope !== undefined) {
              yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
            }
          },
        );

        scheduleUnsettledReplyVerification = Effect.fn(
          "AcpAdapter.scheduleUnsettledReplyVerification",
        )(function* (context: ActiveAcpTurn) {
          if (unsettledReplyVerifyGraceMillis === undefined) return;
          yield* cancelUnsettledReplyVerification(context);
          if (
            followsAgentWorkState ||
            context.promptSettled ||
            context.finalized ||
            context.interrupted ||
            context.replyOpen ||
            !pendingPromptSteersSent(context) ||
            context.inactivityOutcomeCheck === undefined
          ) {
            return;
          }
          if (yield* Deferred.isDone(context.promptWireSettled)) return;
          if (hasDeferredBackgroundWork(context, ignoreDetachableCommand)) return;
          if (yield* promptInactivityPaused(context, ignoreDetachableCommand)) return;
          const verifyGeneration = context.unsettledReplyVerifyGeneration;
          const runtimeGeneration = yield* Ref.get(runtimeCallbackGeneration);
          const dispatched = context.promptDispatched;
          const activitySeq = promptActivitySeq;
          context.unsettledReplyVerifyFiber = yield* Effect.gen(function* () {
            yield* Effect.sleep(Duration.millis(unsettledReplyVerifyGraceMillis));
            // Read before the permit so Stop and the next turn never wait on it. This check
            // leaves `lastBackgroundProgressTokens` to the inactivity watchdog.
            const backgroundActivity = yield* readPromptBackgroundActivity(context.nativeThreadId);
            yield* runtimeTransitionPermit.withPermit(
              retireFinishedSilentPrompt(
                context,
                runtimeGeneration,
                verifyGeneration,
                dispatched,
                activitySeq,
                backgroundActivity,
              ),
            );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (context.unsettledReplyVerifyGeneration === verifyGeneration) {
                  context.unsettledReplyVerifyFiber = undefined;
                }
              }),
            ),
            Effect.forkIn(sessionScope),
          );
        });

        const readPromptBackgroundActivity = Effect.fn("AcpAdapter.readPromptBackgroundActivity")(
          function* (sessionId: string) {
            if (flavor.readPromptBackgroundActivity === undefined) return undefined;
            // A failed or hung read reports no background work, so a silent prompt still retires.
            return yield* flavor.readPromptBackgroundActivity(sessionId, runtimeStartedAt).pipe(
              Effect.timeout(PROMPT_BACKGROUND_ACTIVITY_READ_TIMEOUT),
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to read ACP prompt background activity", {
                  driver,
                  reason: Cause.isTimeoutError(Cause.squash(cause)) ? "timeout" : "defect",
                }).pipe(Effect.as(undefined)),
              ),
            );
          },
        );

        /**
         * Holds the transition permit from the deadline check through process teardown,
         * so Stop and the next turn see either a running prompt or a replaced runtime.
         */
        const retireInactivePrompt = Effect.fn("AcpAdapter.retireInactivePrompt")(function* (
          context: ActiveAcpTurn,
          generation: number,
          timeoutMillis: number,
          dispatched: Deferred.Deferred<void, never>,
          activity: AcpPromptBackgroundActivity | undefined,
        ) {
          const retired = yield* runRuntimeCallbackAtGeneration(
            generation,
            Effect.gen(function* () {
              if (
                context.finalized ||
                context.interrupted ||
                context.promptDispatched !== dispatched
              )
                return "done" as const;
              if ((yield* Ref.get(activeTurn)) !== context) return "done" as const;
              if (yield* Deferred.isDone(context.promptWireSettled)) return "done" as const;
              const now = yield* Clock.currentTimeMillis;
              if (context.lastProgressAt + timeoutMillis > now) return "rearm" as const;
              const previousTokens = context.lastBackgroundProgressTokens;
              context.lastBackgroundProgressTokens = activity?.progressTokens;
              const backgroundAdvanced =
                activity !== undefined &&
                (activity.holdsDeadline ||
                  activity.progressTokens.some(
                    (token) => previousTokens?.includes(token) !== true,
                  ));
              if (backgroundAdvanced || (yield* promptInactivityPaused(context))) {
                context.lastProgressAt = now;
                return "rearm" as const;
              }
              context.inactivityWatchdog = undefined;
              openAgentRequests.clear();
              yield* quarantineNativeTransportAtGeneration(generation);
              yield* advanceRuntimeCallbackGeneration;
              yield* requireRuntimeRestart;
              yield* terminalizeOpenForegroundTools(context, "failed");
              yield* clearTerminatedBackgroundWork(true);
              // Bounded: it runs under the transition permit that Stop and the next turn wait on.
              const checkPromptOutcome = context.inactivityOutcomeCheck;
              const expectedTurnUserInputs = expectedRetiredTurnUserInputs(context);
              const recorded =
                checkPromptOutcome === undefined
                  ? undefined
                  : yield* checkPromptOutcome(
                      { stopReason: "end_turn" },
                      {
                        retired: true,
                        ...(expectedTurnUserInputs === undefined ? {} : { expectedTurnUserInputs }),
                      },
                    ).pipe(
                      Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                      Effect.catchCause((cause) =>
                        Effect.logError("failed to check a silent ACP prompt's outcome", {
                          driver,
                          cause,
                        }).pipe(Effect.as(undefined)),
                      ),
                    );
              // Retirement stops background work the last check still saw, so a finished reply
              // does not make the turn completed.
              const stopsBackgroundWork = context.lastBackgroundProgressTokens !== undefined;
              if (
                recorded === "completed" &&
                !stopsBackgroundWork &&
                pendingPromptSteersSent(context)
              ) {
                yield* finalizeTurn(context, "completed");
                return { _tag: "completed" as const };
              }
              const failed = recorded === "completed" ? undefined : recorded;
              return { _tag: "fail" as const, failed };
            }),
          );
          if (Option.isNone(retired)) return "done" as const;
          if (retired.value === "done" || retired.value === "rearm") {
            return retired.value;
          }
          yield* Effect.logWarning("orchestration-v2.acp-prompt-inactive", {
            driver,
            providerSessionId: input.providerSessionId,
            providerTurnId: context.providerTurnId,
            timeoutMillis,
          });
          const processConfirmedDead = yield* teardownRuntimeForInactivity(context);
          if (retired.value._tag === "fail") {
            const { failed } = retired.value;
            const minutes = Math.max(1, Math.round(timeoutMillis / 60_000));
            const inactivityMessage = `${flavor.runtimeHarness ?? driver} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so Onicode stopped the turn and restarted the agent. Send a message to continue.`;
            const teardownBlockedFailure = makeProviderFailure({
              class: "provider_error",
              code: "acp_teardown_failed",
              retryable: false,
              message: inactivityMessage,
            });
            const terminalFailure = !processConfirmedDead
              ? failed !== undefined &&
                !isAcpNetworkOutcomeFailure(failed.failure) &&
                failed.failure.retryable !== true
                ? failed.failure
                : teardownBlockedFailure
              : (failed?.failure ??
                makeProviderFailure({
                  class: "transport_error",
                  code: "provider_unresponsive",
                  retryable: true,
                  message: inactivityMessage,
                }));
            const reportedNetworkRetries =
              processConfirmedDead && isAcpNetworkOutcomeFailure(failed?.failure)
                ? Math.max(context.networkResumes, context.networkResumesSpentTotal)
                : 0;
            const recoveryBlocked = !processConfirmedDead || failed?.unknownPromptDelivery === true;
            yield* finalizeTurn(context, "failed", terminalFailure, {
              ...(failed === undefined ? {} : { threadDisposition: failed.threadDisposition }),
              ...(processConfirmedDead &&
              context.inactivityPromptIsInitial &&
              failed?.resumeWith === "resend"
                ? { promptDropped: true as const }
                : {}),
              ...(reportedNetworkRetries > 0
                ? { priorNetworkRetries: NonNegativeInt.make(reportedNetworkRetries) }
                : {}),
              ...(recoveryBlocked ? { recoveryBlocked: true } : {}),
            });
          }
          return "retired" as const;
        });

        const watchPromptInactivity = Effect.fn("AcpAdapter.watchPromptInactivity")(function* (
          context: ActiveAcpTurn,
          generation: number,
          timeoutMillis: number,
          dispatched: Deferred.Deferred<void, never>,
        ) {
          yield* Deferred.await(dispatched);
          const dispatchedAt = yield* Clock.currentTimeMillis;
          if (context.promptDispatched !== dispatched) return;
          context.lastProgressAt = dispatchedAt;
          while (context.promptDispatched === dispatched) {
            const sliceStartedAt = yield* Clock.currentTimeMillis;
            const remaining = context.lastProgressAt + timeoutMillis - sliceStartedAt;
            if (remaining > 0) {
              const slice = Math.min(remaining, ACP_PROMPT_INACTIVITY_SLICE_MILLIS);
              yield* Effect.sleep(Duration.millis(slice));
              // Host sleep is not agent silence. Timers either fire late on wake (macOS, Windows)
              // or pause while the wall clock jumps (Linux); both overrun a short slice.
              const now = yield* Clock.currentTimeMillis;
              if (
                context.promptDispatched === dispatched &&
                now - sliceStartedAt > slice + ACP_HOST_SLEEP_TOLERANCE_MILLIS
              ) {
                context.lastProgressAt = now;
              }
              continue;
            }
            // Read before the permits so callbacks, Stop and the next turn never wait on it;
            // retirement then revalidates the prompt against anything that arrived meanwhile.
            const activity = yield* readPromptBackgroundActivity(context.nativeThreadId);
            const outcome = yield* runtimeTransitionPermit.withPermit(
              retireInactivePrompt(context, generation, timeoutMillis, dispatched, activity),
            );
            yield* options.testHooks?.onPromptInactivityCheck?.(outcome) ?? Effect.void;
            if (outcome !== "rearm") return;
          }
        });

        const imageAttachmentBlocks = Effect.fnUntraced(function* (
          attachments: ReadonlyArray<ChatAttachment>,
        ) {
          const blocks: Array<EffectAcpSchema.ContentBlock> = [];
          const corruptedNotes: Array<string> = [];
          for (const attachment of attachments.filter(isProviderNativeImageAttachment)) {
            const path = host.resolveAttachmentPath(attachment as ChatAttachment);
            if (path === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `Invalid attachment id '${attachment.id}'`,
              });
            }
            const bytes = yield* fileSystem.readFile(path).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: `Failed to read attachment '${attachment.id}'`,
                    reason: "attachment_unreadable",
                    payload: cause,
                  }),
              ),
            );
            const validated = validateImageBytes(bytes);
            if (!validated.ok) {
              yield* Effect.logWarning(
                "Skipping corrupted inline image attachment for ACP prompt",
                {
                  driver,
                  bytes: bytes.length,
                  detail: validated.detail,
                },
              );
              corruptedNotes.push(
                formatCorruptedImageNote(attachment.name, bytes.length, validated.detail),
              );
              continue;
            }
            blocks.push({
              type: "image",
              data: Buffer.from(bytes).toString("base64"),
              mimeType: validated.mimeType,
            });
          }
          return { blocks, corruptedNotes };
        });

        const promptAttachmentBlocks = Effect.fnUntraced(function* (
          messageText: string,
          attachments: ReadonlyArray<ChatAttachment>,
        ) {
          const setup = yield* Ref.get(activeSessionSetup);
          const promptCapabilities = setup?.initializeResult.agentCapabilities?.promptCapabilities;
          if (!flavor.buildAttachmentPrompt) {
            const blocks: Array<EffectAcpSchema.ContentBlock> = [];
            if (supportsImagePrompts) {
              const images = yield* imageAttachmentBlocks(attachments);
              blocks.push(...images.blocks);
              if (images.corruptedNotes.length > 0) {
                blocks.push({ type: "text", text: images.corruptedNotes.join("\n") });
              }
            }
            if (promptCapabilities?.audio !== true) return blocks;
            // Five minutes of 16 kHz mono PCM16 fits in 10 MiB. Larger files stay path-only.
            let remaining = 10 * 1024 * 1024;
            for (const attachment of attachments) {
              if (
                attachment.type !== "file" ||
                ("source" in attachment && attachment.source?._tag === "pasted-text") ||
                !attachment.name.toLowerCase().endsWith(".wav") ||
                attachment.sizeBytes <= 44 ||
                attachment.sizeBytes > remaining
              )
                continue;
              const path = host.resolveAttachmentPath(attachment);
              if (path === null) continue;
              const bytes = yield* fileSystem
                .stream(path, { bytesToRead: attachment.sizeBytes + 1 })
                .pipe(
                  Stream.takeWhile(
                    (chunk, index) =>
                      index > 0 ||
                      hasWavHeader(Buffer.from(chunk.subarray(0, 12)), attachment.sizeBytes),
                  ),
                  Stream.runCollect,
                  Effect.map((chunks) => Buffer.concat(chunks)),
                  Effect.option,
                );
              if (Option.isNone(bytes) || bytes.value.length !== attachment.sizeBytes) continue;
              if (!hasWavAudio(bytes.value)) continue;
              remaining -= bytes.value.length;
              // ACP audio has no filename, and some files in the list may be path-only.
              if (attachments.length > 1)
                blocks.push({ type: "text", text: `[Audio from ${path}]` });
              blocks.push({
                type: "audio",
                data: bytes.value.toString("base64"),
                mimeType: "audio/wav",
              });
            }
            return blocks;
          }
          return yield* flavor
            .buildAttachmentPrompt({
              text: messageText,
              attachments,
              resolveAttachmentPath: host.resolveAttachmentPath,
              promptCapabilities,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: "Failed to build ACP attachment prompt",
                    payload: cause,
                  }),
              ),
            );
        });

        const resolvePromptParts = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          sessionId: string,
        ) {
          const mcpSession = yield* mcpSessions.read(turnInput.threadId);
          const effectiveAppContext =
            flavor.dynamicAppContext === undefined
              ? turnInput.appContext
              : flavor.dynamicAppContext({
                  appContext: turnInput.appContext,
                  capabilities: mcpSession?.capabilities,
                });
          const instructionState = {
            interactionMode: turnInput.runtimePolicy.interactionMode,
            hasOniMcp: mcpSession !== undefined,
            hasDeviceTools: hasDeviceAccess(mcpSession?.capabilities),
          } satisfies OniAcpInstructionState;
          const userText =
            flavor.rewriteUserText === undefined
              ? turnInput.message.text
              : yield* flavor
                  .rewriteUserText(turnInput.message.text, turnInput)
                  .pipe(
                    Effect.provideService(
                      ChildProcessSpawner.ChildProcessSpawner,
                      childProcessSpawner,
                    ),
                  );
          const messageText = yield* providerMessageTextWithAttachmentPaths({
            text: userText,
            attachments: turnInput.message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
            resolveExtractedTextPath: host.resolveExtractedTextPath,
          });
          const isNativeSlashCommand = ProviderAdapter.opensWithSlashCommand(userText);
          const attachmentBlocks = yield* promptAttachmentBlocks(
            messageText,
            turnInput.message.attachments,
          );
          const sessionSetup = yield* Ref.get(activeSessionSetup);
          const runtimeInstructions = buildRuntimeInstructions({
            harness: flavor.runtimeHarness ?? driver,
            model: turnInput.modelSelection.model,
            runtimePolicy: turnInput.runtimePolicy,
            pullRequestLinking:
              sessionSetup === null ||
              flavor.sessionCarriesPullRequestLinking?.(sessionSetup.initializeResult) !== true,
          });
          yield* seedDeliveryRecord({
            sessionId,
            record: turnInput.providerThread.nativeMetadata?.acpDelivered,
            appContext: effectiveAppContext,
            instructionState,
            runtimeInstructions,
          });
          // Read delivery state after the awaits above, so a compaction that lands
          // while the prompt is prepared still resends the notes in this prompt.
          const previousInstructionState = (yield* Ref.get(promptInstructionStates)).get(sessionId);
          const compactionMarker = (yield* Ref.get(compactionMarkers)).get(sessionId);
          const deliveredContext = (yield* Ref.get(deliveredAppContext)).get(sessionId);
          const appContextEntries = unsentAcpAppContext(
            effectiveAppContext,
            deliveredContext,
            isNativeSlashCommand,
          );
          const text = oniAcpPromptWithInstructions({
            prompt: messageText,
            state: instructionState,
            ...(previousInstructionState === undefined || compactionMarker !== undefined
              ? {}
              : { previousState: previousInstructionState }),
          });
          // The agent keeps its own history, so resend only after compaction or when the text changes.
          const sendRuntimeInstructions =
            !isNativeSlashCommand &&
            (compactionMarker !== undefined ||
              (yield* Ref.get(promptRuntimeInstructions)).get(sessionId) !== runtimeInstructions);
          const promptText = flavor.buildAttachmentPrompt ? trimMessageText(text) : text;
          const prompt: Array<EffectAcpSchema.ContentBlock> =
            promptText.length > 0 ? [{ type: "text", text: promptText }] : [];
          prompt.push(...attachmentBlocks);
          if (prompt.length === 0) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "ACP turn requires non-empty text or attachments",
            });
          }
          if (appContextEntries.length > 0) {
            prompt.unshift(
              ...renderAcpAppContext(
                appContextEntries,
                deliveredContext,
                deliveredContext,
                flavor.trustedAppContextKeys,
              ).map((block) => ({ type: "text" as const, text: block })),
            );
          }
          if (sendRuntimeInstructions) {
            prompt.push({ type: "text", text: runtimeInstructions });
          }
          return {
            prompt,
            instructionState: text === messageText ? undefined : instructionState,
            runtimeInstructions: sendRuntimeInstructions ? runtimeInstructions : undefined,
            appContextEntries,
            compactionMarker,
          };
        });

        const pendingBackgroundWork = Effect.gen(function* () {
          if ((yield* Ref.get(pendingWakeHandoffs)) > 0) return true;
          if (
            [...pendingWirePrompts].some(
              (entry) => entry.turn.finalized && !entry.detachedForCommandHold,
            )
          ) {
            return true;
          }
          const rootSessionId = yield* Ref.get(activeSessionId);
          if (yield* hasRunningDetachedAwaitedCommands(rootSessionId)) return true;
          if (!postSettleContinuationEnabled && !followsAgentWorkState) return false;
          if (
            followsAgentWorkState &&
            rootSessionId !== null &&
            hasWorkingDescendant(rootSessionId)
          )
            return true;
          if (
            followsAgentWorkState &&
            (agentWork?.state === "running" ||
              agentWork?.state === "requires_action" ||
              agentRequests.size > 0)
          )
            return true;
          if ((yield* Ref.get(wakeBuffer)).length > 0) return true;
          if ((yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0) return true;
          if (yield* Ref.get(continuationRequested)) return true;
          if ((yield* Ref.get(runningBackgroundTaskIds)).size > 0) return true;
          // Any listed work counts, including a kind this client cannot show.
          if (rootSessionId !== null && liveAgentBackgroundWork(rootSessionId).length > 0)
            return true;
          const active = yield* Ref.get(activeTurn);
          if (
            active !== null &&
            [...active.subagents.values()].some(acpSubagentHasPendingBackgroundWork)
          ) {
            return true;
          }
          const carryover = yield* Ref.get(carryoverSubagents);
          if (carryover !== null && carryover.subagents.some(acpSubagentHasPendingBackgroundWork)) {
            return true;
          }
          return false;
        });

        const restartRuntimeAfterTeardownIfRequired = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
          resumeSessionId?: string,
        ) {
          const restartRequired = yield* Ref.get(runtimeRestartRequired);
          if (!restartRequired) return false;
          yield* reportStartupPhase("launch");
          yield* restartAcpRuntime(threadId, resumeSessionId).pipe(
            Effect.onError(() => reportStartupPhase(undefined)),
          );
          relaunchRestartEpoch = runtimeRestartEpoch;
          // Still required until the new agent starts (`runtimeStartedAfterRestart`): start is
          // lazy, so a failure or stop before then must relaunch again.
          yield* Ref.set(activeSessionId, null);
          yield* Ref.set(resumedSessionAwaitingFirstPrompt, null);
          yield* Ref.set(activeSessionSetup, null);
          yield* resetPublishedCatalogKey;
          yield* Ref.set(activeSelection, null);
          yield* Ref.set(activeInteractionMode, null);
          // A failed prompt may have been dropped, so the fresh runtime sends Onicode's notes again.
          yield* Ref.set(promptInstructionStates, new Map());
          yield* Ref.set(promptRuntimeInstructions, new Map());
          yield* Ref.set(deliveredAppContext, new Map());
          yield* Ref.set(compactionMarkers, new Map());
          yield* Ref.set(completedCompactionIds, new Set());
          yield* Ref.set(snapshot, emptySnapshotState());
          return true;
        });
        // An agent that answered and then exited has required another restart since its launch.
        // The epoch is read inside the update, so that exit cannot land between check and clear.
        const runtimeStartedAfterRestart = Effect.gen(function* () {
          const launchedAt = relaunchRestartEpoch;
          relaunchRestartEpoch = undefined;
          yield* Ref.update(
            runtimeRestartRequired,
            (required) => required && launchedAt !== runtimeRestartEpoch,
          );
          yield* reportStartupPhase(undefined);
        });

        const commitAcpAppContext = Effect.fnUntraced(function* (input: {
          readonly context: ActiveAcpTurn;
          readonly entries: ReadonlyArray<AcpAppContextEntry>;
          readonly compactionMarker: symbol | undefined;
          readonly sequence: number;
          readonly delivered: Effect.Effect<void> | undefined;
        }) {
          if (input.entries.length === 0) return;
          if (
            (yield* Ref.get(compactionMarkers)).get(input.context.nativeThreadId) !==
            input.compactionMarker
          ) {
            return;
          }
          const freshEntries = input.entries.filter(
            (entry) =>
              (input.context.appContextCommittedSequence.get(entry.key) ?? 0) < input.sequence,
          );
          if (freshEntries.length === 0) return;
          for (const entry of freshEntries) {
            input.context.appContextCommittedSequence.set(entry.key, input.sequence);
          }
          yield* Ref.update(deliveredAppContext, (current) => {
            const updated = new Map(current);
            updated.set(
              input.context.nativeThreadId,
              mergeAcpAppContext(current.get(input.context.nativeThreadId), freshEntries),
            );
            return updated;
          });
          if (input.delivered !== undefined) yield* input.delivered;
        });

        const rollbackOfferedAppContext = (
          context: ActiveAcpTurn,
          appContext: AcpPromptAppContext | undefined,
        ) => {
          if (
            appContext?.offered !== undefined &&
            context.appContextOffered === appContext.offered
          ) {
            context.appContextOffered = appContext.before;
          }
        };

        // Untraced: a few Ref writes inside the prompt's own span.
        const recordPromptDeliveryFor = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          promptParts: Effect.Success<ReturnType<typeof resolvePromptParts>> | null,
          appContext: AcpPromptAppContext | undefined,
        ) {
          const sessionId = context.nativeThreadId;
          yield* Ref.update(promptInstructionStates, (current) => {
            if (promptParts?.instructionState === undefined) return current;
            const updated = new Map(current);
            updated.set(sessionId, promptParts.instructionState);
            return updated;
          });
          yield* Ref.update(promptRuntimeInstructions, (current) => {
            if (promptParts?.runtimeInstructions === undefined) return current;
            const updated = new Map(current);
            updated.set(sessionId, promptParts.runtimeInstructions);
            return updated;
          });
          if (
            !context.interrupted &&
            !(context.finalized && context.finalizedStatus !== "completed")
          ) {
            if (appContext !== undefined) {
              yield* commitAcpAppContext({
                context,
                entries: appContext.entries,
                compactionMarker: appContext.compactionMarker,
                sequence: appContext.sequence,
                delivered: appContext.delivered,
              });
            }
          } else {
            rollbackOfferedAppContext(context, appContext);
          }
          yield* Ref.update(compactionMarkers, (current) => {
            if (promptParts?.instructionState === undefined) return current;
            const observedMarker = promptParts.compactionMarker;
            if (observedMarker === undefined || current.get(sessionId) !== observedMarker)
              return current;
            const updated = new Map(current);
            updated.delete(sessionId);
            return updated;
          });
        });

        // A prompt released on `assistant.idle` records there; its late response, maybe after a
        // newer turn's prompt, must not record again.
        const recordPromptDeliveryOnce = (
          context: ActiveAcpTurn,
          promptParts: Effect.Success<ReturnType<typeof resolvePromptParts>> | null,
          appContext: AcpPromptAppContext | undefined,
        ) => {
          let recorded = false;
          return Effect.suspend(() => {
            if (recorded) return Effect.void;
            recorded = true;
            return recordPromptDeliveryFor(context, promptParts, appContext);
          });
        };

        // Untraced: called inside followPrompt's settlement path.
        const awaitSteerNowGateThenRun = Effect.fnUntraced(function* <A, E, R>(
          context: ActiveAcpTurn,
          generation: number,
          body: Effect.Effect<A, E, R>,
        ) {
          for (;;) {
            const gate = context.steerNowSettlementGate;
            if (gate !== null) {
              yield* Deferred.await(gate);
              continue;
            }
            const result = yield* runRuntimeCallbackAtGeneration(
              generation,
              Effect.gen(function* () {
                const armedGate = context.steerNowSettlementGate;
                if (armedGate !== null) {
                  return { retry: true as const, gate: armedGate };
                }
                return { retry: false as const, value: yield* body };
              }),
            );
            if (Option.isNone(result)) return Option.none<A>();
            if (result.value.retry) {
              yield* Deferred.await(result.value.gate);
              continue;
            }
            return Option.some(result.value.value);
          }
        });

        const compactRemovedSteerOrdinals = (
          context: ActiveAcpTurn,
          ordinals: ReadonlyArray<number>,
          excluded?: ReadonlySet<PendingPromptSteer>,
        ) => {
          const uniqueDescending = [...new Set(ordinals.filter((ordinal) => ordinal > 0))].sort(
            (left, right) => right - left,
          );
          for (const removedOrdinal of uniqueDescending) {
            if (context.sentSteerUserInputCount > 0) {
              context.sentSteerUserInputCount -= 1;
            }
            for (const other of context.pendingPromptSteers) {
              if (
                (excluded === undefined || !excluded.has(other)) &&
                other.expectedUserInputOrdinal > removedOrdinal
              ) {
                other.expectedUserInputOrdinal -= 1;
              }
            }
          }
        };

        const mergePromptAppContexts = (
          steers: ReadonlyArray<PendingPromptSteer>,
        ): AcpPromptAppContext | undefined => {
          const contexts = steers
            .map((steer) => steer.appContext)
            .filter((appContext): appContext is AcpPromptAppContext => appContext !== undefined);
          if (contexts.length === 0) return undefined;
          if (contexts.length === 1) return contexts[0];
          const last = contexts[contexts.length - 1]!;
          const currentEpoch = contexts.filter(
            (appContext) => appContext.compactionMarker === last.compactionMarker,
          );
          const first = currentEpoch[0]!;
          const entriesByKey = new Map<string, AcpAppContextEntry>();
          for (const appContext of currentEpoch) {
            for (const entry of appContext.entries) {
              entriesByKey.set(entry.key, entry);
            }
          }
          const deliveredEffects = currentEpoch
            .map((appContext) => appContext.delivered)
            .filter((effect): effect is Effect.Effect<void> => effect !== undefined);
          return {
            entries: [...entriesByKey.values()],
            offered: last.offered,
            before: first.before,
            compactionMarker: last.compactionMarker,
            sequence: last.sequence,
            delivered:
              deliveredEffects.length === 0
                ? undefined
                : Effect.forEach(deliveredEffects, (effect) => effect, { discard: true }),
          };
        };

        const hasActiveNativePromptUpTo = (
          context: ActiveAcpTurn,
          upToSequence: number,
        ): boolean => {
          for (const seq of context.activeNativePromptSequences) {
            if (seq <= upToSequence) return true;
          }
          return false;
        };

        const notifySteerNowCancelDrain = (context: ActiveAcpTurn) =>
          Effect.suspend(() => {
            const drain = context.steerNowCancelDrain;
            if (drain === null || hasActiveNativePromptUpTo(context, drain.upToSequence)) {
              return Effect.void;
            }
            context.steerNowCancelDrain = null;
            return Deferred.succeed(drain.settled, undefined).pipe(Effect.asVoid);
          });

        const trackNativePromptWire = <A, E, R>(
          context: ActiveAcpTurn,
          sequence: number,
          effect: Effect.Effect<A, E, R>,
        ) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              context.activeNativePromptSequences.add(sequence);
            }),
            () => effect,
            () =>
              Effect.sync(() => {
                context.activeNativePromptSequences.delete(sequence);
              }).pipe(Effect.andThen(notifySteerNowCancelDrain(context))),
          );

        const createSteerPromptRunner = (params: {
          readonly context: ActiveAcpTurn;
          readonly generation: number;
          readonly sequence: number;
          readonly released: Deferred.Deferred<void>;
          readonly dispatched: Deferred.Deferred<void, never>;
          readonly trackedSteers: ReadonlyArray<PendingPromptSteer>;
          readonly resendGenerations: ReadonlyMap<PendingPromptSteer, number>;
          readonly untrackedOrdinal?: {
            value: number;
            readonly replacesAbsentPrompt?: boolean;
          };
          readonly bypassSteerNowGate?: Deferred.Deferred<void, never> | undefined;
          readonly abortWhenSuperseded?: boolean;
        }) => {
          const isStillOwned = () =>
            params.trackedSteers.length === 0 ||
            params.trackedSteers.some(
              (steer) => steer.resendGeneration === params.resendGenerations.get(steer),
            );
          const isAborted = () =>
            params.context.finalized ||
            params.context.interrupted ||
            params.sequence <= params.context.steerNowCancelledUpToSequence ||
            !isStillOwned() ||
            (params.abortWhenSuperseded === true &&
              params.context.promptSequence !== params.sequence);
          let lastAttempt: Deferred.Deferred<void, never> | null = null;
          const clearLastAttempt = () => {
            for (const steer of params.trackedSteers) {
              if (
                steer.resendGeneration === params.resendGenerations.get(steer) &&
                steer.attemptDispatched === lastAttempt
              ) {
                steer.attemptDispatched = null;
              }
            }
          };
          const compactRejectedOrdinal = runRuntimeCallbackAtGeneration(
            params.generation,
            Effect.sync(() => {
              if (
                params.context.finalized ||
                params.sequence <= params.context.steerNowCancelledUpToSequence ||
                !isStillOwned()
              ) {
                return;
              }
              if (params.trackedSteers.length === 0) {
                const current = params.untrackedOrdinal?.value ?? 0;
                if (current > 0) {
                  params.untrackedOrdinal!.value = 0;
                  if (
                    params.untrackedOrdinal?.replacesAbsentPrompt === true &&
                    params.context.absentPromptUserInputs > 0
                  ) {
                    params.context.absentPromptUserInputs -= 1;
                  }
                  compactRemovedSteerOrdinals(params.context, [current]);
                }
                return;
              }
              const owned = params.trackedSteers.filter(
                (steer) =>
                  steer.resendGeneration === params.resendGenerations.get(steer) &&
                  steer.expectedUserInputOrdinal > 0,
              );
              if (owned.length === 0) return;
              const ordinals = owned.map((steer) => steer.expectedUserInputOrdinal);
              const ownedSet = new Set(owned);
              for (const steer of owned) {
                steer.expectedUserInputOrdinal = 0;
              }
              compactRemovedSteerOrdinals(params.context, ordinals, ownedSet);
            }),
          ).pipe(Effect.asVoid);
          const clearRetryGate = Effect.suspend(() => {
            const gate = params.context.pendingSteerRetryGates.get(params.sequence);
            if (gate === undefined) return Effect.void;
            params.context.pendingSteerRetryGates.delete(params.sequence);
            return Deferred.succeed(gate, undefined).pipe(Effect.asVoid);
          });
          const runAttempt = Effect.fnUntraced(function* (
            payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
          ) {
            return yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                if (!(yield* Deferred.isDone(params.context.initialPromptEntered))) {
                  yield* restore(
                    Effect.raceFirst(
                      Deferred.await(params.context.initialPromptEntered),
                      Deferred.await(params.context.completed),
                    ),
                  );
                }
                let attempt: Deferred.Deferred<void, never> | undefined;
                for (;;) {
                  if (isAborted()) break;
                  const holdsActiveSteerNowGate =
                    params.bypassSteerNowGate !== undefined &&
                    params.context.steerNowSettlementGate === params.bypassSteerNowGate;
                  let blockingGate: Deferred.Deferred<void, never> | undefined;
                  if (!holdsActiveSteerNowGate) {
                    for (const [seq, gate] of params.context.pendingSteerRetryGates) {
                      if (seq < params.sequence) {
                        blockingGate = gate;
                        break;
                      }
                    }
                  }
                  if (blockingGate !== undefined) {
                    yield* restore(
                      Effect.raceFirst(
                        Deferred.await(blockingGate),
                        Deferred.await(params.context.completed),
                      ),
                    );
                    continue;
                  }
                  const freezeGate = params.context.steerNowSettlementGate;
                  if (freezeGate !== null && !holdsActiveSteerNowGate) {
                    yield* restore(
                      Effect.raceFirst(
                        Deferred.await(freezeGate),
                        Deferred.await(params.context.completed),
                      ),
                    );
                    continue;
                  }
                  const prepared = yield* runRuntimeCallbackAtGeneration(
                    params.generation,
                    Effect.sync(() => {
                      if (isAborted()) return { _tag: "Aborted" as const };
                      const holdsGateNow =
                        params.bypassSteerNowGate !== undefined &&
                        params.context.steerNowSettlementGate === params.bypassSteerNowGate;
                      if (!holdsGateNow) {
                        for (const [seq, gate] of params.context.pendingSteerRetryGates) {
                          if (seq < params.sequence) {
                            return { _tag: "Wait" as const, gate };
                          }
                        }
                        const armedFreezeGate = params.context.steerNowSettlementGate;
                        if (armedFreezeGate !== null) {
                          return { _tag: "Wait" as const, gate: armedFreezeGate };
                        }
                      }
                      if (params.trackedSteers.length === 0) {
                        if (
                          params.untrackedOrdinal !== undefined &&
                          params.untrackedOrdinal.value === 0
                        ) {
                          params.untrackedOrdinal.value = ++params.context.sentSteerUserInputCount;
                          if (params.untrackedOrdinal.replacesAbsentPrompt === true) {
                            params.context.absentPromptUserInputs += 1;
                          }
                        }
                      } else {
                        const needsOrdinal = params.trackedSteers.filter(
                          (steer) =>
                            steer.resendGeneration === params.resendGenerations.get(steer) &&
                            steer.expectedUserInputOrdinal === 0,
                        );
                        if (needsOrdinal.length > 0) {
                          const nextOrdinal = ++params.context.sentSteerUserInputCount;
                          for (const steer of needsOrdinal) {
                            steer.expectedUserInputOrdinal = nextOrdinal;
                          }
                        }
                      }
                      const created = Deferred.makeUnsafe<void, never>();
                      if (params.trackedSteers.length > 0) {
                        lastAttempt = created;
                        for (const steer of params.trackedSteers) {
                          if (steer.resendGeneration === params.resendGenerations.get(steer)) {
                            steer.attemptDispatched = created;
                          }
                        }
                      }
                      params.context.pendingSteerDispatchAttempts.add(created);
                      return { _tag: "Ready" as const, attempt: created };
                    }),
                  );
                  const outcome = Option.getOrUndefined(prepared);
                  if (outcome === undefined || outcome._tag === "Aborted") break;
                  if (outcome._tag === "Wait") {
                    yield* restore(
                      Effect.raceFirst(
                        Deferred.await(outcome.gate),
                        Deferred.await(params.context.completed),
                      ),
                    );
                    continue;
                  }
                  attempt = outcome.attempt;
                  break;
                }
                if (attempt === undefined) {
                  return yield* new EffectAcpErrors.AcpTransportError({
                    method: "session/prompt",
                    detail: "Turn ended before the queued prompt-steer could dispatch.",
                    cause: null,
                  });
                }
                const currentAttempt = attempt;
                const forward = yield* Deferred.await(currentAttempt).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      params.context.pendingSteerDispatchAttempts.delete(currentAttempt);
                    }),
                  ),
                  Effect.andThen(Deferred.succeed(params.dispatched, undefined)),
                  Effect.andThen(clearRetryGate),
                  Effect.forkIn(sessionScope),
                );
                return yield* restore(
                  trackNativePromptWire(
                    params.context,
                    params.sequence,
                    runtime.prompt(payload, {
                      dispatched: currentAttempt,
                      released: params.released,
                      freshTurn: false,
                    }),
                  ),
                ).pipe(
                  Effect.onExit((exit) =>
                    Effect.sync(() => {
                      params.context.pendingSteerDispatchAttempts.delete(currentAttempt);
                    }).pipe(
                      Effect.andThen(
                        Exit.isSuccess(exit)
                          ? Deferred.succeed(params.dispatched, undefined).pipe(
                              Effect.andThen(clearRetryGate),
                            )
                          : Deferred.isDone(currentAttempt).pipe(
                              Effect.flatMap((done) =>
                                done
                                  ? Deferred.succeed(params.dispatched, undefined).pipe(
                                      Effect.andThen(clearRetryGate),
                                    )
                                  : Effect.void,
                              ),
                            ),
                      ),
                      Effect.andThen(Fiber.interrupt(forward)),
                    ),
                  ),
                );
              }),
            );
          });
          const waitForRootRequests = Effect.gen(function* () {
            yield* Deferred.await(params.context.completed).pipe(
              Effect.timeoutOption(STEER_PENDING_REQUEST_RETRY_INTERVAL),
            );
            while (
              !isAborted() &&
              [...(yield* Ref.get(pendingRuntimeRequests)).values()].some(
                (pending) => pending.sessionId === params.context.nativeThreadId,
              )
            ) {
              yield* Deferred.await(params.context.completed).pipe(
                Effect.timeoutOption(STEER_PENDING_REQUEST_RETRY_INTERVAL),
              );
            }
          });
          const runWithRetryLoop = (
            payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
            remainingRetries = STEER_PENDING_REQUEST_MAX_RETRIES,
          ): Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError> =>
            runAttempt(payload).pipe(
              Effect.catchIf(
                (error) =>
                  remainingRetries > 0 &&
                  flavor.isSteerBlockedByPendingRequestError?.(error) === true &&
                  !isAborted(),
                () =>
                  Effect.gen(function* () {
                    clearLastAttempt();
                    // Compact out this rejected attempt's ordinal so any steer accepted ahead of
                    // our retry shifts down to match agy's real inbox order.
                    yield* compactRejectedOrdinal;
                    if (!params.context.pendingSteerRetryGates.has(params.sequence)) {
                      params.context.pendingSteerRetryGates.set(
                        params.sequence,
                        yield* Deferred.make<void, never>(),
                      );
                    }
                    yield* waitForRootRequests;
                    if (isAborted()) {
                      return yield* new EffectAcpErrors.AcpTransportError({
                        method: "session/prompt",
                        detail: "Turn ended before the waiting prompt-steer could retry.",
                        cause: null,
                      });
                    }
                    return yield* runWithRetryLoop(payload, remainingRetries - 1);
                  }),
              ),
            );
          const runWithRetry = (
            payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
            remainingRetries = STEER_PENDING_REQUEST_MAX_RETRIES,
          ): Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError> =>
            runWithRetryLoop(payload, remainingRetries).pipe(Effect.ensuring(clearRetryGate));
          return { isStillOwned, clearLastAttempt, runWithRetry };
        };

        /** Follows a turn's `session/prompt`; a prompt-steer's prompt supersedes the one before. */
        const followPrompt = (
          context: ActiveAcpTurn,
          prompt: (
            superseded: () => boolean,
          ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
          settle: {
            readonly generation: number;
            readonly checkPromptOutcome: AcpPromptOutcomeCheck | undefined;
            readonly promptParts: Effect.Success<ReturnType<typeof resolvePromptParts>> | null;
            readonly promptBlocks: ReadonlyArray<EffectAcpSchema.ContentBlock> | null;
            readonly appContext?: AcpPromptAppContext | undefined;
            readonly compactSession: AcpAdapterFlavor["compactSession"];
            readonly ownsSteers?: () => boolean;
            readonly hasTrackedSteers?: boolean;
            readonly onBlockedSteerExhausted?: () => Effect.Effect<void>;
          },
        ): Effect.Effect<void> => {
          const sequence = ++context.promptSequence;
          const promptDispatchedForSequence = context.promptDispatched;
          context.livePromptWireSequences.add(sequence);
          const superseded = () => context.promptSequence !== sequence;
          const recordPromptDelivery =
            settle.compactSession !== undefined
              ? Effect.void
              : recordPromptDeliveryOnce(context, settle.promptParts, settle.appContext);
          context.recordPromptDelivery = recordPromptDelivery;
          return Ref.get(sessionDeliveryGeneration).pipe(
            Effect.flatMap((deliveryGeneration) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  const pending: PendingWirePrompt = {
                    turn: context,
                    detachedForCommandHold: false,
                  };
                  pendingWirePrompts.add(pending);
                  return pending;
                }),
                () => prompt(superseded),
                (pending) =>
                  Effect.sync(() => {
                    pendingWirePrompts.delete(pending);
                  }),
              ).pipe(
                Effect.onExit((exit) =>
                  Effect.suspend(() => {
                    context.livePromptWireSequences.delete(sequence);
                    if (
                      !Exit.isFailure(exit) ||
                      Cause.hasInterruptsOnly(exit.cause) ||
                      superseded()
                    ) {
                      return Effect.void;
                    }
                    const error = Cause.findError(exit.cause);
                    const hasFallbackLiveWire =
                      settle.onBlockedSteerExhausted !== undefined &&
                      Result.isSuccess(error) &&
                      flavor.isSteerBlockedByPendingRequestError?.(error.success) === true &&
                      [...context.livePromptWireSequences].some(
                        (live) => live > context.steerNowCancelledUpToSequence,
                      );
                    return hasFallbackLiveWire
                      ? Effect.void
                      : Deferred.succeed(context.promptWireSettled, undefined).pipe(Effect.asVoid);
                  }),
                ),
                // Settle the wire before the completion callback's permit so a settled-soft
                // Stop sees the native return. Capture usage only before finalize: a late
                // response must not flip a settled turn.
                Effect.tap((result) =>
                  Effect.suspend(() => {
                    if (flavor.reportsPerTurnPromptUsage === true && !context.finalized) {
                      context.promptUsage = addAcpUsage(context.promptUsage, result.usage);
                    }
                    return superseded()
                      ? Effect.void
                      : Deferred.succeed(context.promptWireSettled, undefined).pipe(Effect.asVoid);
                  }),
                ),
                Effect.tap(() => options.testHooks?.afterPromptWireSettled?.() ?? Effect.void),
                Effect.flatMap((result) =>
                  awaitSteerNowGateThenRun(
                    context,
                    settle.generation,
                    Effect.gen(function* () {
                      // Record delivery only for this session: rollback via newSession can reuse both process and session id.
                      if ((yield* Ref.get(sessionDeliveryGeneration)) !== deliveryGeneration)
                        return;
                      // Grok cancels locally, refusals discard the prompt, and errors need a retry.
                      // Native compaction sends no prompt, and the compacted session needs the notes.
                      const steersRemovedForResend =
                        settle.ownsSteers !== undefined && !settle.ownsSteers();
                      const deferredToSteerDelivery =
                        settle.hasTrackedSteers === true &&
                        context.steerDeliveryWatcher !== undefined;
                      if (settle.compactSession !== undefined) {
                        yield* markSessionCompacted(context.nativeThreadId);
                      } else if (steersRemovedForResend || deferredToSteerDelivery) {
                        // Tracked steers with a delivery watcher commit/roll back app context on confirmation.
                      } else if (
                        result.stopReason !== "cancelled" &&
                        result.stopReason !== "refusal" &&
                        result.stopReason !== "error"
                      ) {
                        yield* recordPromptDelivery;
                      } else {
                        rollbackOfferedAppContext(context, settle.appContext);
                      }
                      if (
                        sequence <= context.steerNowCancelledUpToSequence &&
                        (!context.interrupted || superseded())
                      ) {
                        return;
                      }
                      if (context.finalized) return;
                      if (followsAgentWorkState) {
                        // ACP v2 agents that skip the user_message echo still settle once prompt+idle complete.
                        if (!context.workAccepted && !superseded() && agentWork?.state === "idle") {
                          context.workAccepted = true;
                          yield* settleIdleWork(context);
                        }
                        return;
                      }
                      const settlePromptResult = Effect.gen(function* () {
                        if (context.finalized) return;
                        yield* cancelUnsettledReplyVerification(context);
                        // ACP v2 reports a failed prompt through its idle stop reason, not an RPC error.
                        const outcome =
                          settle.checkPromptOutcome === undefined ||
                          context.interrupted ||
                          result.stopReason === "error" ||
                          result.stopReason === "cancelled"
                            ? undefined
                            : yield* settle.checkPromptOutcome(result);
                        const cancelledPermission =
                          context.cancelledPermissionInPrompt !== null &&
                          sequence <= context.cancelledPermissionInPrompt;
                        if (
                          context.cancelledPermissionInPrompt !== null &&
                          (cancelledPermission || sequence >= context.cancelledPermissionInPrompt)
                        ) {
                          context.cancelledPermissionInPrompt = null;
                        }
                        const deniedAbort =
                          flavor.abortsTurnOnPermissionDeny === true &&
                          !context.interrupted &&
                          !cancelledPermission &&
                          result.stopReason !== "cancelled" &&
                          result.stopReason !== "refusal" &&
                          result.stopReason !== "error" &&
                          context.deniedPermissionInPrompt !== null &&
                          sequence <= context.deniedPermissionInPrompt.promptSequence
                            ? context.deniedPermissionInPrompt
                            : null;
                        if (
                          context.deniedPermissionInPrompt !== null &&
                          (deniedAbort !== null ||
                            sequence >= context.deniedPermissionInPrompt.promptSequence)
                        ) {
                          context.deniedPermissionInPrompt = null;
                        }
                        const rawOutcomeFailure = outcome === "completed" ? undefined : outcome;
                        const suppressedPermissionAbort =
                          cancelledPermission &&
                          rawOutcomeFailure?.failure.code === ACP_PERMISSION_DENIED_TURN_ABORT_CODE;
                        const outcomeFailure = suppressedPermissionAbort
                          ? undefined
                          : rawOutcomeFailure;
                        const cancelledByPermissionAbort =
                          cancelledPermission &&
                          flavor.abortsTurnOnPermissionDeny === true &&
                          result.stopReason !== "refusal" &&
                          result.stopReason !== "error";
                        const hiddenFailure: AcpPromptOutcomeFailure | undefined =
                          outcomeFailure !== undefined
                            ? outcomeFailure.failure.code ===
                                ACP_PERMISSION_DENIED_TURN_ABORT_CODE && deniedAbort !== null
                              ? {
                                  ...outcomeFailure,
                                  resumeWith: acpPermissionDeniedResumePrompt(deniedAbort.source),
                                }
                              : outcomeFailure
                            : deniedAbort !== null
                              ? {
                                  failure: makeProviderFailure({
                                    class: "permission_error",
                                    message: `${flavor.runtimeHarness ?? "The agent"} stopped this turn after a tool permission was denied.`,
                                    code: ACP_PERMISSION_DENIED_TURN_ABORT_CODE,
                                    retryable: false,
                                  }),
                                  threadDisposition: "reusable",
                                  resumeWith: acpPermissionDeniedResumePrompt(deniedAbort.source),
                                  maxResumes: ACP_PERMISSION_DENIED_MAX_RESUMES,
                                  retryDelayMs: null,
                                }
                              : undefined;
                        const resumeWith = hiddenFailure?.resumeWith;
                        const maxResumes = Math.max(1, hiddenFailure?.maxResumes ?? 1);
                        const isPermissionDeniedAbort =
                          hiddenFailure?.failure.code === ACP_PERMISSION_DENIED_TURN_ABORT_CODE;
                        const isNetworkOutcome =
                          !isPermissionDeniedAbort &&
                          isAcpNetworkOutcomeFailure(hiddenFailure?.failure);
                        if (
                          isNetworkOutcome &&
                          (hiddenFailure?.sawModelProgress === true ||
                            context.promptCompletedToolSequence === sequence)
                        ) {
                          context.networkResumes = 0;
                          context.networkProgressReset = true;
                        }
                        const initialNetworkBudget =
                          !context.networkProgressReset &&
                          context.input.remainingNetworkRetries !== undefined
                            ? Math.min(
                                maxResumes,
                                Math.max(0, Math.floor(context.input.remainingNetworkRetries)),
                              )
                            : maxResumes;
                        const remainingTurnNetworkBudget = Math.max(
                          0,
                          ACP_MAX_TOTAL_NETWORK_RESUMES_PER_TURN - context.networkResumesSpentTotal,
                        );
                        const effectiveMaxResumes = isNetworkOutcome
                          ? Math.min(
                              initialNetworkBudget,
                              context.networkResumes + remainingTurnNetworkBudget,
                            )
                          : maxResumes;
                        const usedResumes = isPermissionDeniedAbort
                          ? context.permissionDenyResumes
                          : isNetworkOutcome
                            ? context.networkResumes
                            : context.outcomeResumes;
                        if (
                          hiddenFailure !== undefined &&
                          resumeWith !== undefined &&
                          steersWithPrompt &&
                          usedResumes < effectiveMaxResumes
                        ) {
                          const attempt = usedResumes + 1;
                          if (isPermissionDeniedAbort) {
                            context.permissionDenyResumes = attempt;
                          } else if (isNetworkOutcome) {
                            context.networkResumes = attempt;
                            context.networkResumesSpentTotal += 1;
                          } else {
                            context.outcomeResumes = attempt;
                          }
                          const retryDelayMs =
                            hiddenFailure.retryDelayMs !== undefined
                              ? hiddenFailure.retryDelayMs
                              : maxResumes > 1
                                ? Math.min(2_000 * 2 ** (attempt - 1), 30_000)
                                : null;
                          yield* reportProviderRetry({
                            sessionId: context.nativeThreadId,
                            failure: hiddenFailure.failure,
                            attempt,
                            maxAttempts: effectiveMaxResumes,
                            retryDelayMs,
                          });
                          const watchdog = context.inactivityWatchdog;
                          context.inactivityWatchdog = undefined;
                          if (watchdog !== undefined) {
                            yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
                          }
                          yield* cancelOutcomeResume(context);
                          const isResend = resumeWith === "resend";
                          const resendOverride =
                            isResend && settle.promptBlocks !== null
                              ? {
                                  promptParts: settle.promptParts,
                                  promptBlocks: settle.promptBlocks,
                                }
                              : null;
                          context.outcomeResumeFiber = yield* Effect.gen(function* () {
                            if (retryDelayMs !== null && retryDelayMs > 0) {
                              yield* Effect.sleep(retryDelayMs);
                            }
                            const ready = yield* runRuntimeCallbackAtGeneration(
                              settle.generation,
                              Effect.sync(() => {
                                if (context.finalized || context.interrupted || superseded()) {
                                  if (!superseded()) {
                                    context.outcomeResumeFiber = undefined;
                                  }
                                  return false;
                                }
                                return true;
                              }),
                            );
                            if (!Option.contains(ready, true)) return;
                            yield* steerWithPrompt(
                              {
                                threadId: context.input.threadId,
                                runId: context.input.runId,
                                providerThread: context.input.providerThread,
                                providerTurnId: context.providerTurnId,
                                message: isResend
                                  ? context.input.message
                                  : {
                                      ...context.input.message,
                                      text: resumeWith,
                                      attachments: [],
                                    },
                              },
                              false,
                              sequence,
                              resendOverride,
                              isResend,
                            ).pipe(
                              Effect.catchCause(() =>
                                runRuntimeCallbackAtGeneration(
                                  settle.generation,
                                  Effect.gen(function* () {
                                    if (context.finalized || context.interrupted || superseded())
                                      return;
                                    context.outcomeResumeFiber = undefined;
                                    yield* requireRuntimeRestart;
                                    yield* terminalizeOpenForegroundTools(context, "failed");
                                    const reportedNetworkRetries = isNetworkOutcome
                                      ? Math.max(
                                          context.networkResumes,
                                          context.networkResumesSpentTotal,
                                        )
                                      : 0;
                                    yield* finalizeTurn(context, "failed", hiddenFailure.failure, {
                                      childTurnsContinue: hasSurvivingBackgroundWork(context),
                                      threadDisposition: hiddenFailure.threadDisposition,
                                      ...(settle.promptParts !== null &&
                                      hiddenFailure.resumeWith === "resend"
                                        ? { promptDropped: true as const }
                                        : {}),
                                      ...(reportedNetworkRetries > 0
                                        ? {
                                            priorNetworkRetries:
                                              NonNegativeInt.make(reportedNetworkRetries),
                                          }
                                        : {}),
                                      ...(hiddenFailure.unknownPromptDelivery === true
                                        ? { recoveryBlocked: true }
                                        : {}),
                                    });
                                  }),
                                ),
                              ),
                            );
                          }).pipe(
                            Effect.asVoid,
                            Effect.forkIn(sessionScope, { startImmediately: true }),
                          );
                          return;
                        }
                        if (hiddenFailure !== undefined) {
                          yield* requireRuntimeRestart;
                        }
                        const failure =
                          hiddenFailure?.failure ??
                          (context.interrupted
                            ? undefined
                            : stopReasonFailure(result.stopReason, result.error));
                        const status =
                          failure !== undefined
                            ? "failed"
                            : result.stopReason === "cancelled" || cancelledByPermissionAbort
                              ? context.interrupted
                                ? "interrupted"
                                : "cancelled"
                              : "completed";
                        if (defersFinalizeForBackgroundWork && !context.interrupted) {
                          yield* settlePrompt(context, status);
                          for (const [taskId, completion] of context.backgroundCommands) {
                            if (completion === null) continue;
                            yield* finishRegisteredBackgroundTool({ taskId, ...completion });
                          }
                        }
                        if (failure !== undefined) {
                          yield* terminalizeOpenForegroundTools(context, "failed");
                          const reportedNetworkRetries = isNetworkOutcome
                            ? Math.max(context.networkResumes, context.networkResumesSpentTotal)
                            : 0;
                          // Unlike an RPC failure, the agent survives an idle error, so its
                          // background tools and subagents keep reporting to this run.
                          yield* finalizeTurn(context, "failed", failure, {
                            childTurnsContinue: hasSurvivingBackgroundWork(context),
                            ...(result.stopReason === "refusal" ||
                            (settle.promptParts !== null && hiddenFailure?.resumeWith === "resend")
                              ? { promptDropped: true as const }
                              : {}),
                            ...(hiddenFailure === undefined
                              ? {}
                              : { threadDisposition: hiddenFailure.threadDisposition }),
                            ...(reportedNetworkRetries > 0
                              ? { priorNetworkRetries: NonNegativeInt.make(reportedNetworkRetries) }
                              : {}),
                            ...(hiddenFailure?.unknownPromptDelivery === true
                              ? { recoveryBlocked: true }
                              : {}),
                          });
                          return;
                        }
                        if (status === "completed") {
                          context.networkResumes = 0;
                          context.networkProgressReset = true;
                          if (isCompactCommand(context.input.message)) {
                            const completedCompaction = yield* readUnseenPendingCompaction(
                              context.nativeThreadId,
                            );
                            if (completedCompaction !== undefined) {
                              yield* markSessionCompacted(
                                context.nativeThreadId,
                                completedCompaction.compactionId,
                              );
                            }
                          }
                        }
                        yield* reconcileOutlivingSubagents(context);
                        if (context.finalized) return;
                        const deferredBackgroundWork =
                          defersFinalizeForBackgroundWork &&
                          !context.interrupted &&
                          hasDeferredBackgroundWork(context);
                        const pendingReply =
                          !deferredBackgroundWork &&
                          defersFinalizeForBackgroundWork &&
                          status === "completed" &&
                          !context.interrupted &&
                          flavor.hasPendingReply !== undefined
                            ? yield* flavor.hasPendingReply(context.nativeThreadId, false).pipe(
                                Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                                Effect.map((value) => value === true),
                                Effect.orElseSucceed(() => false),
                              )
                            : false;
                        const pendingSteerReply =
                          !pendingReply &&
                          deferredBackgroundWork &&
                          status === "completed" &&
                          !context.interrupted &&
                          context.pendingPromptSteers.length > 0 &&
                          flavor.hasPendingReply !== undefined
                            ? yield* flavor.hasPendingReply(context.nativeThreadId, false).pipe(
                                Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                                Effect.map((value) => value === true),
                                Effect.orElseSucceed(() => false),
                              )
                            : false;
                        if (context.finalized) return;
                        if (deferredBackgroundWork || pendingReply) {
                          if (!pendingReply && !pendingSteerReply) {
                            yield* settlePendingPromptSteers(context, status);
                          }
                          yield* closeTextStreams(context);
                          yield* schedulePostSettleHoldExpiry(context);
                          if (pendingReply || pendingSteerReply) {
                            context.replyOpen = true;
                            context.steerBoundary?.onReplyResumed?.();
                            if (pendingReply) yield* scheduleDeferredFinalize(context);
                          }
                          yield* (
                            options.testHooks?.afterPromptSettledWithBackgroundWork?.() ??
                            Effect.void
                          );
                          return;
                        }
                        if (status === "cancelled" && !cancelledPermission) {
                          // Nobody stopped this turn; if the agent exits now, its exit fails the turn.
                          context.promptSettled = true;
                          context.promptSettledStatus = status;
                          const generation = context.backgroundFinalizeGeneration;
                          yield* Effect.sleep(ACP_UNREQUESTED_CANCEL_EXIT_GRACE).pipe(
                            Effect.andThen(
                              Effect.suspend(() =>
                                context.finalized ||
                                context.backgroundFinalizeGeneration !== generation
                                  ? Effect.void
                                  : finalizeTurn(context, status),
                              ),
                            ),
                            Effect.forkIn(sessionScope),
                            Effect.asVoid,
                          );
                          return;
                        }
                        yield* finalizeTurn(context, status);
                      });
                      if (superseded()) {
                        if (
                          result.stopReason !== "cancelled" &&
                          result.stopReason !== "refusal" &&
                          result.stopReason !== "error" &&
                          (context.supersededHealthySettlement === null ||
                            sequence > context.supersededHealthySettlement.sequence)
                        ) {
                          context.supersededHealthySettlement = {
                            sequence,
                            settle: settlePromptResult,
                          };
                        }
                        return;
                      }
                      context.supersededHealthySettlement = null;
                      yield* settlePromptResult;
                    }),
                  ).pipe(
                    Effect.andThen(() => options.testHooks?.afterPromptCallback?.() ?? Effect.void),
                    Effect.asVoid,
                  ),
                ),
                Effect.catchCause((cause) =>
                  Effect.gen(function* () {
                    const rawError = Cause.findError(cause);
                    const rawFailure = Cause.squash(cause);
                    // Wait briefly for child exit status when transport EOF wins the race against waitpid.
                    const needsExitStatusWait =
                      !context.interrupted &&
                      !context.finalized &&
                      !superseded() &&
                      !(
                        Result.isSuccess(rawError) && rawError.success._tag === "AcpRequestError"
                      ) &&
                      !isAcpProcessExitedCause(rawFailure) &&
                      acpMidTurnTerminationFailureCode(rawFailure) === "process_stream_ended";
                    const settledExitError = needsExitStatusWait
                      ? yield* Deferred.await(exitStatusDeferredFor(settle.generation)).pipe(
                          Effect.timeoutOption(Duration.millis(ACP_EOF_EXIT_STATUS_WAIT_MS)),
                          Effect.provideService(Clock.Clock, wallClock),
                          Effect.map(Option.getOrUndefined),
                        )
                      : undefined;
                    return yield* awaitSteerNowGateThenRun(
                      context,
                      settle.generation,
                      Effect.gen(function* () {
                        if ((yield* Ref.get(sessionDeliveryGeneration)) !== deliveryGeneration)
                          return;
                        if (
                          sequence <= context.steerNowCancelledUpToSequence &&
                          (!context.interrupted || superseded())
                        ) {
                          return;
                        }
                        const deferredToSteerDelivery =
                          settle.hasTrackedSteers === true &&
                          context.steerDeliveryWatcher !== undefined;
                        if (
                          !deferredToSteerDelivery &&
                          (settle.ownsSteers === undefined || settle.ownsSteers())
                        ) {
                          rollbackOfferedAppContext(context, settle.appContext);
                        }
                        const initialUndispatchedFailure =
                          sequence === 1 &&
                          !(yield* Deferred.isDone(promptDispatchedForSequence)) &&
                          !(yield* Deferred.isDone(context.initialPromptEntered));
                        if (context.finalized || (superseded() && !initialUndispatchedFailure))
                          return;
                        const error = Cause.findError(cause);
                        // Exhausted -32603 on a mid-turn steer reverts the steer without killing an
                        // active earlier prompt that is still live on the wire or already finished cleanly.
                        if (
                          !context.interrupted &&
                          settle.onBlockedSteerExhausted !== undefined &&
                          Result.isSuccess(error) &&
                          flavor.isSteerBlockedByPendingRequestError?.(error.success) === true
                        ) {
                          const fallbackSequence = Math.max(
                            0,
                            ...[...context.livePromptWireSequences].filter(
                              (live) => live > context.steerNowCancelledUpToSequence,
                            ),
                          );
                          if (fallbackSequence > 0) {
                            context.promptSequence = fallbackSequence;
                            yield* settle.onBlockedSteerExhausted();
                            return;
                          }
                          const retained = context.supersededHealthySettlement;
                          if (
                            retained !== null &&
                            retained.sequence > context.steerNowCancelledUpToSequence
                          ) {
                            context.supersededHealthySettlement = null;
                            context.promptSequence = retained.sequence;
                            yield* settle.onBlockedSteerExhausted();
                            yield* Deferred.succeed(context.promptWireSettled, undefined);
                            yield* retained.settle;
                            return;
                          }
                          yield* Deferred.succeed(context.promptWireSettled, undefined);
                        }
                        // Native close rejects prompts cancelled before insertion with -32800.
                        const interrupted =
                          context.interrupted ||
                          (pendingStopCloseTurn === context &&
                            Result.isSuccess(error) &&
                            error.success._tag === "AcpRequestError" &&
                            error.success.code === -32800);
                        const failure = Cause.squash(cause);
                        // A resumed prompt stands in for an outcome failure, which always restarts.
                        if (
                          !interrupted &&
                          (context.outcomeResumes > 0 ||
                            context.networkResumes > 0 ||
                            context.networkResumesSpentTotal > 0 ||
                            context.permissionDenyResumes > 0 ||
                            flavor.restartRuntimeAfterPromptError?.(failure) === true)
                        ) {
                          yield* requireRuntimeRestart;
                        }
                        // An agent that answered with an error may still finish tools it started,
                        // never pending ones; any other failure means its process or pipe is gone.
                        const agentAnswered =
                          Result.isSuccess(error) && error.success._tag === "AcpRequestError";
                        // The prompt answered with an error, so its detached work reports as after a settle.
                        if (agentAnswered) context.promptSettled = true;
                        if (!interrupted) {
                          yield* terminalizeOpenForegroundTools(context, "failed", {
                            unstartedOnly: agentAnswered,
                          });
                          if (!agentAnswered) {
                            yield* terminalizeOpenSubagents(context, "failed");
                            yield* clearTerminatedBackgroundWork();
                          }
                        }
                        const effectiveFailure = settledExitError ?? failure;
                        const rawPromptError =
                          flavor.promptFailure?.(effectiveFailure) ??
                          makeProviderFailure({
                            cause: effectiveFailure,
                            class: acpDefaultPromptFailureClass(effectiveFailure),
                          });
                        const exitCode = !interrupted
                          ? acpMidTurnTerminationFailureCode(effectiveFailure)
                          : undefined;
                        const promptError =
                          rawPromptError.class === "transport_error" &&
                          rawPromptError.code == null &&
                          exitCode !== undefined
                            ? {
                                ...rawPromptError,
                                class: "transport_error" as const,
                                code: exitCode,
                                retryable: true,
                              }
                            : rawPromptError;
                        const promptDropped =
                          !interrupted &&
                          (initialUndispatchedFailure || (yield* isInitialPromptDropped(context)));
                        const reportedNetworkRetries =
                          !interrupted && isAcpNetworkOutcomeFailure(promptError)
                            ? Math.max(context.networkResumes, context.networkResumesSpentTotal)
                            : 0;
                        yield* finalizeTurn(
                          context,
                          interrupted ? "interrupted" : "failed",
                          promptError,
                          {
                            ...(agentAnswered && !interrupted
                              ? { childTurnsContinue: hasSurvivingBackgroundWork(context) }
                              : {}),
                            ...(promptDropped ? { promptDropped: true } : {}),
                            ...(promptError.code === "CORRUPTED_MEDIA"
                              ? { threadDisposition: "broken" as const }
                              : {}),
                            ...(reportedNetworkRetries > 0
                              ? {
                                  priorNetworkRetries: NonNegativeInt.make(reportedNetworkRetries),
                                }
                              : {}),
                          },
                        ).pipe(
                          Effect.andThen(
                            Effect.logWarning("orchestration-v2.acp-prompt-failed", {
                              driver,
                              providerSessionId: input.providerSessionId,
                              providerThreadId: context.input.providerThread.id,
                              providerTurnId: context.providerTurnId,
                              cause,
                            }),
                          ),
                        );
                      }),
                    ).pipe(Effect.asVoid);
                  }),
                ),
              ),
            ),
          );
        };

        const startTurnUnlocked = Effect.fn("AcpAdapter.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterTurnInput) {
            yield* awaitRuntimeTeardown();
            const existing = yield* Ref.get(activeTurn);
            if (existing !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `ACP provider turn ${existing.providerTurnId} is still active`,
                reason: "previous_turn_active",
              });
            }
            useProviderThreadIdentity(turnInput.providerThread);
            // load/resume can invoke client methods; install the incoming policy before activation.
            latestRuntimePolicy = turnInput.runtimePolicy;
            const requestedSessionId = yield* nativeThreadId(driver, turnInput.providerThread);
            yield* failInitialSessionActivation(requestedSessionId);
            if (
              flavor.shouldRestartRuntimeBeforeTurn !== undefined &&
              (canResumeSession || canLoadSession) &&
              !acpIsProviderContinuationMessage(turnInput.message) &&
              !acpIsAppOwnedWakeTurn(turnInput.message) &&
              (yield* Ref.get(activeSessionId)) === requestedSessionId &&
              (yield* Ref.get(detachedBackgroundCommands)).size === 0 &&
              !(yield* releasedToolRunning) &&
              !(yield* pendingBackgroundWork) &&
              (yield* flavor.shouldRestartRuntimeBeforeTurn(runtime))
            ) {
              yield* Ref.set(runtimeRestartRequired, true);
            }
            const rotation = flavor.credentialRotation;
            if (rotation !== undefined) {
              const state = yield* rotation.state(turnInput.threadId);
              if (
                state === "expired" ||
                (state === "rotate" &&
                  (canResumeSession || canLoadSession) &&
                  (yield* Ref.get(activeSessionId)) === requestedSessionId &&
                  (yield* Ref.get(detachedBackgroundCommands)).size === 0 &&
                  !(yield* releasedToolRunning) &&
                  !(yield* pendingBackgroundWork) &&
                  !(yield* rotation.busy(turnInput.threadId)))
              ) {
                yield* Ref.set(runtimeRestartRequired, true);
              }
            }
            const restartAfterInterrupt = yield* restartRuntimeAfterTeardownIfRequired(
              turnInput.threadId,
              requestedSessionId,
            );
            const needsSessionActivation =
              (yield* Ref.get(activeSessionId)) !== requestedSessionId || restartAfterInterrupt;
            if (needsSessionActivation) {
              const activated = yield* activateSession(
                requestedSessionId,
                turnInput.threadId,
                restartAfterInterrupt,
              );
              yield* Ref.set(activeSessionId, activated.sessionId);
              yield* Ref.set(loadingSessionId, null);
              yield* setActiveSessionSetup(activated);
              // An activation reply can lack a usable model list. After a failed configure, the
              // next send activates again instead of reusing that list.
              yield* configureSession(
                activated,
                turnInput.modelSelection,
                turnInput.runtimePolicy,
              ).pipe(Effect.onError(() => Ref.set(activeSessionId, null)));
              yield* Ref.set(activeSelection, turnInput.modelSelection);
              yield* Ref.set(activeInteractionMode, turnInput.runtimePolicy.interactionMode);
            } else {
              const configuredSelection = yield* Ref.get(activeSelection);
              const configuredInteractionMode = yield* Ref.get(activeInteractionMode);
              if (
                configuredSelection === null ||
                !modelSelectionsEqual(configuredSelection, turnInput.modelSelection) ||
                configuredInteractionMode !== turnInput.runtimePolicy.interactionMode ||
                (yield* Ref.get(configuredRuntimeMode)) !== turnInput.runtimePolicy.runtimeMode
              ) {
                const currentSessionSetup = yield* Ref.get(activeSessionSetup);
                if (currentSessionSetup === null) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: `ACP session ${requestedSessionId} has no active setup metadata`,
                  });
                }
                yield* configureSession(
                  currentSessionSetup,
                  turnInput.modelSelection,
                  turnInput.runtimePolicy,
                );
                yield* Ref.set(activeSelection, turnInput.modelSelection);
                yield* Ref.set(activeInteractionMode, turnInput.runtimePolicy.interactionMode);
              }
            }
            // Checked after activation: a loaded session advertises its own commands.
            const compactionSetup = yield* Ref.get(activeSessionSetup);
            const sessionCommandNames =
              flavor.compactViaAdvertisedCommand === true && isCompactionMessage(turnInput.message)
                ? yield* SubscriptionRef.changes(advertisedCommandNames).pipe(
                    Stream.map((names) => names.get(requestedSessionId)),
                    Stream.filter((names) => names !== undefined),
                    Stream.runHead,
                    Effect.timeoutOption(ACP_LOADED_COMMANDS_WAIT),
                    Effect.map(Option.flatten),
                  )
                : Option.none<ReadonlySet<string>>();
            if (
              isCompactionMessage(turnInput.message) &&
              ((flavor.compactViaAdvertisedCommand === true &&
                !Option.exists(sessionCommandNames, (names) => names.has("compact"))) ||
                (flavor.compactSession !== undefined &&
                  (compactionSetup === null ||
                    !flavor.compactSession.supported(compactionSetup.initializeResult))))
            ) {
              return yield* new ProviderAdapter.ProviderCompactionUnsupportedError({
                driver,
                providerThreadId: turnInput.providerThread.id,
              });
            }
            yield* validateModelSelection(turnInput.modelSelection);
            yield* Ref.set(lastTurnRoute, {
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
            });
            yield* Ref.set(suppressPostSettleMonitorPrompt, false);
            yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
            // Continuations consume existing wake traffic without re-prompting ACP.
            const isContinuationTurn =
              (postSettleContinuationEnabled || followsAgentWorkState) &&
              acpIsProviderContinuationMessage(turnInput.message);
            const isAppOwnedWakeTurn = acpIsAppOwnedWakeTurn(turnInput.message);
            if (!isAppOwnedWakeTurn) {
              yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
            }
            const continuationWasRequested = yield* continuationPermit.withPermit(
              Effect.gen(function* () {
                const wasRequested = yield* Ref.get(continuationRequested);
                const preserveBufferedContinuation = acpTurnStartShouldPreserveContinuation({
                  continuationRequested: wasRequested !== false,
                  isContinuationTurn,
                  wakeBufferLength: (yield* Ref.get(wakeBuffer)).length,
                });
                if (!isContinuationTurn && !isAppOwnedWakeTurn && !preserveBufferedContinuation) {
                  yield* Ref.set(wakeBuffer, []);
                  yield* Ref.set(wakeReports, noWakeReports);
                }
                if (preserveBufferedContinuation) return wasRequested;
                yield* Ref.update(continuationGeneration, (value) => value + 1);
                yield* Ref.set(continuationRequested, false);
                return wasRequested;
              }),
            );
            if (!isContinuationTurn) {
              const preExistingCompaction = yield* readUnseenPendingCompaction(requestedSessionId);
              if (preExistingCompaction !== undefined) {
                yield* markSessionCompacted(requestedSessionId, preExistingCompaction.compactionId);
              }
            }
            const promptParts = isContinuationTurn
              ? null
              : yield* resolvePromptParts(turnInput, requestedSessionId);
            if (!isContinuationTurn) {
              const freshlyResumed = yield* Ref.modify(
                resumedSessionAwaitingFirstPrompt,
                (sessionId) =>
                  sessionId === requestedSessionId ? [true, null] : [false, sessionId],
              );
              if (
                freshlyResumed &&
                flavor.cancelResumedSessionBeforeRestartContinuation === true &&
                turnInput.restartContinuationOfRunId !== undefined
              ) {
                const detachedSubagents =
                  flavor.outlivingSubagentsAtWork === undefined
                    ? []
                    : yield* flavor.outlivingSubagentsAtWork({ sessionId: requestedSessionId });
                if (detachedSubagents.every((child) => child.parked === true)) {
                  yield* runtime.cancel.pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("orchestration-v2.acp-resume-auto-cancel-failed", {
                        driver,
                        providerSessionId: input.providerSessionId,
                        sessionId: requestedSessionId,
                        cause,
                      }),
                    ),
                  );
                }
              }
            }
            const startedAt = yield* DateTime.now;
            const nativeTurnId = `${requestedSessionId}:turn:${turnInput.providerTurnOrdinal}`;
            const providerTurnId = deriveProviderTurnId(nativeTurnId);
            const completed = yield* Deferred.make<void, never>();
            const promptWireSettled = yield* Deferred.make<void, never>();
            const promptDispatched = yield* Deferred.make<void, never>();
            const initialPromptEntered = yield* Deferred.make<void, never>();
            const promptStarted = yield* Deferred.make<void, never>();
            const rememberedContextUsage = (yield* Ref.get(contextUsageBySessionId)).get(
              requestedSessionId,
            );
            const rememberedNativeMetadata = (yield* Ref.get(nativeMetadataBySessionId)).get(
              requestedSessionId,
            );
            const mergedNativeMetadata =
              rememberedNativeMetadata === undefined
                ? (turnInput.providerThread.nativeMetadata ?? null)
                : {
                    ...turnInput.providerThread.nativeMetadata,
                    ...rememberedNativeMetadata,
                  };
            const initialNativeMetadata =
              mergedNativeMetadata?.acpDelivered !== undefined &&
              (yield* Ref.get(compactedSinceRecord)).has(requestedSessionId)
                ? (({ acpDelivered: _compacted, ...rest }) => rest)(mergedNativeMetadata)
                : mergedNativeMetadata;
            if (initialNativeMetadata !== null) {
              yield* Ref.update(nativeMetadataBySessionId, (current) =>
                new Map(current).set(requestedSessionId, initialNativeMetadata),
              );
            }
            const context: ActiveAcpTurn = {
              input: turnInput,
              providerTurnId,
              nativeThreadId: requestedSessionId,
              nativeTurnId,
              startedAt,
              completed,
              itemOrdinals: new Map(),
              outgoingPrompt: isAcpV2Session(yield* Ref.get(activeSessionSetup))
                ? promptParts?.prompt
                : undefined,
              appContextOffered:
                promptParts !== null &&
                promptParts.appContextEntries.length > 0 &&
                (yield* Ref.get(compactionMarkers)).get(requestedSessionId) ===
                  promptParts.compactionMarker
                  ? mergeAcpAppContext(
                      (yield* Ref.get(deliveredAppContext)).get(requestedSessionId),
                      promptParts.appContextEntries,
                    )
                  : undefined,
              appContextCommittedSequence: new Map(),
              appContextSequence: 0,
              user: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
              assistant: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
              reasoning: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
              closingAssistantSegments: [],
              contextUsage: rememberedContextUsage ?? turnInput.providerThread.contextUsage ?? null,
              nativeMetadata: initialNativeMetadata,
              tools: new Map(),
              claimedToolResults: new Map(),
              recoveredImageChars: 0,
              drainedToolResultKeys: new Set(),
              blockedInputRecoveryKeys: new Set(),
              attemptedInputRecoveryKeys: new Set(),
              stoppedToolCallIds: new Set(),
              toolUpdatesSkipped: new Map(),
              toolStartedAt: new Map(),
              subagents: new Map(),
              subagentsBySessionId: new Map(),
              pendingSubagentNotifications: new Map(),
              toolCallIdsByBackgroundTaskId: new Map(),
              backgroundCommands: new Map(),
              persistentBackgroundTaskIds: new Set(),
              unawaitedToolCallIds: new Set(),
              awaitingBackgroundHydration: new Set(),
              pendingInjectedReport: new Set(),
              earlyInjectedReportObserved: false,
              plans: new Map(),
              interrupted: false,
              finalized: false,
              terminalEmitted: false,
              finalizedStatus: null,
              finalizedAtRuntimeExit: null,
              promptSettled: false,
              promptSettledStatus: null,
              workAccepted: false,
              promptWireSettled,
              promptDispatched,
              initialPromptEntered,
              foregroundIdle: yield* Deferred.make<void>(),
              recordPromptDelivery: Effect.void,
              promptSequence: 0,
              livePromptWireSequences: new Set(),
              activeNativePromptSequences: new Set(),
              pendingSteerRetryGates: new Map(),
              pendingSteerDispatchAttempts: new Set(),
              outcomeResumes: 0,
              networkResumes: 0,
              networkResumesSpentTotal: 0,
              networkProgressReset: false,
              promptCompletedToolSequence: 0,
              permissionDenyResumes: 0,
              deniedPermissionInPrompt: null,
              cancelledPermissionInPrompt: null,
              outcomeResumeFiber: undefined,
              promptSentAt: null,
              promptStarted,
              promptUsage: undefined,
              backgroundFinalizeGeneration: 0,
              unsettledReplyVerifyGeneration: 0,
              unsettledReplyVerifyFiber: undefined,
              replyOpen: false,
              sawModelOutputSinceUsage: false,
              sawAssistantTextSinceUsage: false,
              sawNewToolCallOrPlanSinceUsage: false,
              lastReplyEndedWithoutToolCall: false,
              lastUsageHadModelOutputWithoutToolCall: false,
              deferredQuietWaitStartedAt: null,
              nativePromptId: undefined,
              lastProgressAt: 0,
              lastBackgroundProgressTokens: undefined,
              inactivityWatchdog: undefined,
              executedModel: yield* readCurrentSessionModel,
              inactivityOutcomeCheck: undefined,
              inactivityPromptIsInitial: true,
              turnOutcomeCheck: undefined,
              steerBoundary: flavor.promptSteerBoundary?.(),
              pendingPromptSteers: [],
              completedPreSteerStep: null,
              preSteerToolBoundaryPassed: false,
              expectedInitialUserInputs: isContinuationTurn ? 0 : 1,
              absentPromptUserInputs: 0,
              sentSteerUserInputCount: 0,
              steerDeliveryWatcher: undefined,
              steerDeliveryWatcherObservedCount: false,
              steerDeliveryPollFiber: undefined,
              steerNowCancelledUpToSequence: 0,
              steerNowInFlight: false,
              steerNowCancelling: false,
              steerNowSettlementGate: null,
              steerNowCancelDrain: null,
              supersededHealthySettlement: null,
              runCodeResults: new Map(),
              runCodeStatuses: new Map(),
              recordedRunCodeItemStatuses: new Set(),
            };
            const publishActiveTurn = Effect.gen(function* () {
              const carryover = yield* Ref.getAndSet(carryoverSubagents, null);
              let rehydratedCarryoverSubagents: ReadonlyArray<ActiveAcpSubagent> = [];
              if (carryover !== null && carryover.sessionId === requestedSessionId) {
                rehydratedCarryoverSubagents = carryover.subagents;
                for (const subagent of carryover.subagents) {
                  const nativeId = subagent.task.nativeTaskRef?.nativeId ?? null;
                  if (nativeId !== null) {
                    context.subagents.set(nativeId, subagent);
                  }
                  if (subagent.childSessionId !== null) {
                    context.subagentsBySessionId.set(subagent.childSessionId, subagent);
                  }
                }
              } else if (carryover !== null) {
                yield* Effect.forEach(carryover.subagents, stopSubagentTranscriptFollower, {
                  discard: true,
                });
              }
              yield* Ref.set(activeTurn, context);
              yield* Ref.set(lastPromptedTurn, context);
              yield* Ref.set(stoppedRunQuarantine, false);
              if (isContinuationTurn) {
                yield* options.testHooks?.onContinuationTurnPublished?.() ?? Effect.void;
              }
              const runningTurn = providerTurnPayload(context, "running", null);
              yield* emitProviderEvent({
                type: "provider_turn.updated",
                driver,
                threadId: turnInput.threadId,
                providerTurn: runningTurn,
              });
              // ACP reports no goal state: a native /goal runs for as long as the prompt that set it.
              const goalCommand =
                (yield* readCapabilities).turns.supportsNativeGoals === true
                  ? parseGoalCommand(turnInput.message)
                  : null;
              const cachedProviderThread = (yield* Ref.get(providerThreadByNativeSessionId)).get(
                requestedSessionId,
              );
              const runningAwaitedTaskIds = new Set(
                (yield* pendingDetachedAwaitedTasks(requestedSessionId)).map((task) => task.taskId),
              );
              const knownPendingBackgroundTasks = (
                cachedProviderThread?.pendingBackgroundTasks ??
                turnInput.providerThread.pendingBackgroundTasks
              )?.filter((task) => task.awaited !== true || runningAwaitedTaskIds.has(task.taskId));
              const activeProviderThread: OrchestrationV2ProviderThread = {
                ...turnInput.providerThread,
                providerSessionId: input.providerSessionId,
                status: "active",
                contextUsage: context.contextUsage,
                nativeMetadata: context.nativeMetadata,
                ...(knownPendingBackgroundTasks === undefined
                  ? {}
                  : { pendingBackgroundTasks: knownPendingBackgroundTasks }),
                ...(goalCommand?.type === "set"
                  ? { goal: { objective: goalCommand.objective, status: "active" as const } }
                  : turnInput.providerThread.goal == null
                    ? {}
                    : { goal: null }),
                updatedAt: startedAt,
              };
              yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                new Map(current).set(requestedSessionId, activeProviderThread),
              );
              yield* emitProviderEvent({
                type: "provider_thread.updated",
                driver,
                providerThread: activeProviderThread,
              });
              yield* rememberSnapshotMessage({
                createdBy: turnInput.message.createdBy,
                creationSource: turnInput.message.creationSource,
                ...(turnInput.message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: turnInput.message.scheduledTaskId }),
                ...(turnInput.message.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: turnInput.message.senderThreadId }),
                id: turnInput.message.messageId,
                threadId: turnInput.threadId,
                runId: turnInput.runId,
                nodeId: turnInput.rootNodeId,
                role: "user",
                text: turnInput.message.text,
                attachments: [...turnInput.message.attachments],
                streaming: false,
                createdAt: startedAt,
                updatedAt: startedAt,
              });
              if (followsAgentWorkState) {
                yield* isContinuationTurn
                  ? syncNativeChildren(context)
                  : runtimeCallbackPermit.withPermit(syncNativeChildren(context));
              }
              if (
                flavor.subagentsOutlivingPrompt !== undefined &&
                (idleOutlivingSubagents.get(requestedSessionId)?.size ?? 0) > 0
              ) {
                const reconcile = reconcileOutlivingSubagents(context, { allowIdle: false });
                yield* isContinuationTurn ? reconcile : runtimeCallbackPermit.withPermit(reconcile);
              }
              const attached = turnAttached;
              turnAttached = yield* Deferred.make<boolean>();
              yield* Deferred.succeed(attached, true);
              // Every attach ends the deferred-terminal contract, but only the
              // queued provider continuation owns wake traffic. A user turn may
              // start before that continuation and must leave its buffer intact.
              yield* projectDeferredCarryoverTerminals(rehydratedCarryoverSubagents);
            });
            if (isContinuationTurn) {
              // Publish activeTurn and drain buffered wake frames under one permit so live updates cannot cut ahead.
              yield* runtimeCallbackPermit.withPermit(
                Effect.gen(function* () {
                  yield* publishActiveTurn;
                  if (flavor.watchPromptSteerDelivery !== undefined) {
                    context.steerDeliveryWatcher = yield* flavor.watchPromptSteerDelivery({
                      sessionId: requestedSessionId,
                      isContinuationTurn: true,
                    });
                  }
                  // Retain projected terminals during wake drain so monotonic guards reject replayed spawns.
                  yield* Ref.set(continuationRequested, false);
                  yield* Ref.update(wakeReports, ({ reports, offered }) => ({
                    reports: new Map([...reports].filter(([key]) => !offered.has(key))),
                    offered: noWakeReports.offered,
                  }));
                  const takeWakeBuffer = Ref.modify(wakeBuffer, (current) => {
                    const next: Array<EffectAcpSchema.SessionNotification> = [];
                    return [
                      current.filter(
                        (notification) => notification.sessionId === requestedSessionId,
                      ),
                      next,
                    ] as const;
                  });
                  if (followsAgentWorkState) {
                    const liveWork = agentWork;
                    const liveBackgroundWork = agentBackgroundWork;
                    yield* Effect.forEach(yield* takeWakeBuffer, handleSessionUpdate, {
                      discard: true,
                    });
                    agentWork = liveWork;
                    agentBackgroundWork = liveBackgroundWork;
                    context.workAccepted = true;
                    yield* settleIdleWork(context);
                    return;
                  }
                  const drained = yield* takeWakeBuffer;
                  yield* options.testHooks?.onContinuationWakeDrain?.() ?? Effect.void;
                  yield* Effect.forEach(drained, handleSessionUpdate, {
                    concurrency: 1,
                    discard: true,
                  });
                  const drainedWakeCount = drained.length;
                  // A root woken after foreground idle ends on its next idle report.
                  if (drainedWakeCount > 0 && rootForegroundWork !== undefined) {
                    if (rootForegroundWork === "idle") {
                      yield* finalizeTurn(context, "completed");
                    } else {
                      context.workAccepted = true;
                    }
                    return;
                  }
                  yield* settlePrompt(context, "completed");
                  // The replayed reply ended before the prompt counted as settled.
                  yield* reconcileOutlivingSubagents(context);
                  if (drainedWakeCount === 0) {
                    if (continuationWasRequested && defersFinalizeForBackgroundWork) {
                      // A roster wake has no coordinator reply to close with a usage update.
                      if (
                        continuationWasRequested !== "worker" &&
                        flavor.replyEndsWithUsageUpdate === true
                      ) {
                        context.replyOpen = true;
                      }
                      yield* schedulePostSettleHoldExpiry(context);
                      if (hasDeferredBackgroundWork(context)) {
                        yield* rearmDeferredFinalize(context);
                      } else {
                        yield* scheduleDeferredFinalize(context);
                      }
                    } else {
                      yield* finalizeTurn(context, "completed");
                    }
                    return;
                  }
                  if (!context.finalized) {
                    yield* schedulePostSettleHoldExpiry(context);
                    if (hasDeferredBackgroundWork(context)) {
                      yield* rearmDeferredFinalize(context);
                    } else {
                      yield* scheduleDeferredFinalize(context);
                    }
                  }
                }),
              );
              yield* Deferred.succeed(context.initialPromptEntered, undefined);
              return;
            }
            yield* publishActiveTurn;
            if (flavor.watchPromptSteerDelivery !== undefined) {
              context.steerDeliveryWatcher = yield* flavor.watchPromptSteerDelivery({
                sessionId: requestedSessionId,
                isContinuationTurn: false,
              });
            }
            const checkPromptOutcome =
              watchPromptOutcome === undefined
                ? undefined
                : yield* watchPromptOutcome(
                    requestedSessionId,
                    undefined,
                    context.input.modelSelection.model,
                  );
            context.turnOutcomeCheck = checkPromptOutcome;
            context.inactivityOutcomeCheck = checkPromptOutcome;
            context.inactivityPromptIsInitial = true;
            const promptGeneration = yield* Ref.get(runtimeCallbackGeneration);
            const promptOptions = {
              dispatched: context.promptDispatched,
              released: context.foregroundIdle,
              freshTurn: true,
            };
            context.promptSentAt = yield* Clock.currentTimeMillis;
            if (promptInactivityTimeoutMillis !== undefined) {
              context.lastBackgroundProgressTokens = (yield* readPromptBackgroundActivity(
                requestedSessionId,
              ))?.progressTokens;
              context.inactivityWatchdog = yield* watchPromptInactivity(
                context,
                promptGeneration,
                promptInactivityTimeoutMillis,
                promptDispatched,
              ).pipe(Effect.forkIn(sessionScope));
            }
            const compactSession = isCompactionMessage(turnInput.message)
              ? flavor.compactSession
              : undefined;
            const initialAppContext =
              promptParts !== null && promptParts.appContextEntries.length > 0
                ? {
                    entries: promptParts.appContextEntries,
                    offered: context.appContextOffered,
                    before: undefined,
                    compactionMarker: promptParts.compactionMarker,
                    sequence: ++context.appContextSequence,
                    delivered: turnInput.appContextDelivered,
                  }
                : undefined;
            const initialSequence = context.promptSequence + 1;
            yield* followPrompt(
              context,
              (superseded) =>
                compactSession === undefined
                  ? sendPromptWhenIdle(
                      context,
                      () =>
                        Effect.gen(function* () {
                          const promptFiber = yield* trackNativePromptWire(
                            context,
                            initialSequence,
                            runtime.prompt({ prompt: promptParts!.prompt }, promptOptions),
                          ).pipe(Effect.forkChild({ startImmediately: true }));
                          yield* Effect.raceFirst(
                            Deferred.await(context.promptDispatched),
                            Fiber.await(promptFiber).pipe(Effect.asVoid),
                          );
                          if (yield* Deferred.isDone(context.promptDispatched)) {
                            yield* Deferred.succeed(context.initialPromptEntered, undefined);
                          }
                          return yield* Fiber.join(promptFiber);
                        }),
                      superseded,
                    )
                  : Deferred.succeed(context.promptDispatched, undefined).pipe(
                      Effect.andThen(Deferred.succeed(context.initialPromptEntered, undefined)),
                      Effect.andThen(compactSession.compact(runtime, requestedSessionId)),
                      Effect.as({
                        stopReason: "end_turn",
                      } satisfies EffectAcpSchema.PromptResponse),
                    ),
              {
                generation: promptGeneration,
                checkPromptOutcome,
                promptParts,
                promptBlocks: promptParts?.prompt ?? null,
                appContext: initialAppContext,
                compactSession,
              },
            ).pipe(
              Effect.ensuring(Deferred.succeed(context.initialPromptEntered, undefined)),
              Effect.forkIn(sessionScope),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                    // The prompt is sent from a forked fiber, and its failures settle the turn
                    // instead of reaching here, so no prompt was sent when this fails.
                    ...(refusedWithSessionIntact(cause) ? { refusedBeforePrompt: true } : {}),
                  }),
              ),
            ),
        );

        const startTurn = Effect.fn("AcpAdapter.startTurn.transition")(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        ) {
          return yield* runtimeTransitionPermit.withPermit(startTurnUnlocked(turnInput));
        });

        const steerWithPrompt = Effect.fn("AcpAdapter.steerWithPrompt")(function* (
          turnInput: ProviderAdapter.ProviderAdapterSteerInput,
          trackSteer = true,
          expectedPromptSequence?: number,
          overridePrompt?: {
            readonly promptParts: Effect.Success<ReturnType<typeof resolvePromptParts>> | null;
            readonly promptBlocks: ReadonlyArray<EffectAcpSchema.ContentBlock>;
          } | null,
          replacesAbsentPrompt = false,
        ) {
          const isNativeSlashCommand = ProviderAdapter.opensWithSlashCommand(
            turnInput.message.text,
          );
          const text =
            overridePrompt != null
              ? ""
              : yield* providerMessageTextWithAttachmentPaths({
                  text: turnInput.message.text,
                  attachments: turnInput.message.attachments,
                  resolveAttachmentPath: host.resolveAttachmentPath,
                  resolveExtractedTextPath: host.resolveExtractedTextPath,
                });
          const attachmentBlocks =
            overridePrompt != null
              ? []
              : yield* promptAttachmentBlocks(text, turnInput.message.attachments);
          let modelSelectionApplied = false;
          let dispatch: Fiber.Fiber<boolean> | undefined;
          let awaitsRead = false;
          for (;;) {
            const preCheck = yield* Ref.get(activeTurn);
            if (preCheck !== null && preCheck.steerNowSettlementGate !== null) {
              yield* Effect.raceFirst(
                Deferred.await(preCheck.steerNowSettlementGate),
                Deferred.await(preCheck.completed),
              );
              continue;
            }
            const attempt = yield* runtimeTransitionPermit.withPermit(
              Effect.gen(function* () {
                const context = yield* Ref.get(activeTurn);
                if (
                  context === null ||
                  context.finalized ||
                  context.interrupted ||
                  context.providerTurnId !== turnInput.providerTurnId
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
                  });
                }
                if (
                  expectedPromptSequence !== undefined &&
                  context.promptSequence !== expectedPromptSequence
                ) {
                  return { _tag: "Superseded" as const };
                }
                if (context.steerNowSettlementGate !== null) {
                  return {
                    _tag: "RetryGate" as const,
                    gate: context.steerNowSettlementGate,
                    completed: context.completed,
                  };
                }
                if (
                  trackSteer &&
                  (agentRequests.size > 0 || (yield* Ref.get(pendingRuntimeRequests)).size > 0)
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: turnInput.providerTurnId,
                  });
                }
                if (!modelSelectionApplied && turnInput.modelSelection !== undefined) {
                  yield* applyLiveModelSelection({
                    modelSelection: turnInput.modelSelection,
                    runtimePolicy: context.input.runtimePolicy,
                  });
                  modelSelectionApplied = true;
                }
                const generation = yield* Ref.get(runtimeCallbackGeneration);
                const appliedModel =
                  (yield* Ref.get(activeSelection))?.model ?? context.input.modelSelection.model;
                const checkPromptOutcome =
                  watchPromptOutcome === undefined
                    ? undefined
                    : yield* watchPromptOutcome(
                        context.nativeThreadId,
                        context.turnOutcomeCheck,
                        appliedModel,
                      );
                const dispatched = yield* Deferred.make<void, never>();
                const steerSettled = yield* Deferred.make<void, never>();
                let pendingSteer: PendingPromptSteer | undefined;
                let untrackedOrdinalRef:
                  | { value: number; readonly replacesAbsentPrompt?: boolean }
                  | undefined;
                const steered = yield* runRuntimeCallbackAtGeneration(
                  generation,
                  Effect.gen(function* () {
                    if (context.finalized || context.interrupted) {
                      return { _tag: "Stopped" as const };
                    }
                    if (
                      expectedPromptSequence !== undefined &&
                      context.promptSequence !== expectedPromptSequence
                    ) {
                      return { _tag: "Superseded" as const };
                    }
                    if (context.steerNowSettlementGate !== null) {
                      return {
                        _tag: "RetryGate" as const,
                        gate: context.steerNowSettlementGate,
                      };
                    }
                    if (
                      trackSteer &&
                      (agentRequests.size > 0 || (yield* Ref.get(pendingRuntimeRequests)).size > 0)
                    ) {
                      return { _tag: "Declined" as const };
                    }
                    if (trackSteer && context.steerBoundary === undefined) {
                      yield* closeTextStreams(context, "interrupted");
                    }
                    const steerMcpSession =
                      flavor.dynamicAppContext === undefined
                        ? undefined
                        : yield* mcpSessions.read(turnInput.threadId);
                    const effectiveSteerAppContext =
                      flavor.dynamicAppContext === undefined
                        ? turnInput.appContext
                        : flavor.dynamicAppContext({
                            appContext: turnInput.appContext,
                            capabilities: steerMcpSession?.capabilities,
                          });
                    const compactionMarker = (yield* Ref.get(compactionMarkers)).get(
                      context.nativeThreadId,
                    );
                    const committedAppContext = (yield* Ref.get(deliveredAppContext)).get(
                      context.nativeThreadId,
                    );
                    const seenAppContext = context.appContextOffered ?? committedAppContext;
                    const appContextEntries = unsentAcpAppContext(
                      effectiveSteerAppContext,
                      seenAppContext,
                      isNativeSlashCommand,
                    );
                    const appContextBefore = context.appContextOffered;
                    const appContextOffered =
                      appContextEntries.length === 0
                        ? undefined
                        : mergeAcpAppContext(seenAppContext, appContextEntries);
                    const steerAppContext =
                      appContextOffered === undefined
                        ? undefined
                        : {
                            entries: appContextEntries,
                            offered: appContextOffered,
                            before: appContextBefore,
                            compactionMarker,
                            sequence: ++context.appContextSequence,
                            delivered: turnInput.appContextDelivered,
                          };
                    if (appContextOffered !== undefined) {
                      context.appContextOffered = appContextOffered;
                    }
                    const steerPrompt: Array<EffectAcpSchema.ContentBlock> =
                      overridePrompt != null
                        ? [...overridePrompt.promptBlocks]
                        : [
                            ...renderAcpAppContext(
                              appContextEntries,
                              seenAppContext,
                              committedAppContext,
                              flavor.trustedAppContextKeys,
                            ).map((block) => ({ type: "text" as const, text: block })),
                            { type: "text", text },
                            ...attachmentBlocks,
                          ];
                    // The steer prompt carries the turn on, also past a prompt that already settled.
                    context.turnOutcomeCheck ??= checkPromptOutcome;
                    const released = context.foregroundIdle;
                    context.foregroundIdle = yield* Deferred.make<void>();
                    const wasPromptSettled = context.promptSettled;
                    context.promptSettled = false;
                    context.promptSettledStatus = null;
                    context.backgroundFinalizeGeneration += 1;
                    yield* cancelUnsettledReplyVerification(context);
                    context.promptSentAt = yield* Clock.currentTimeMillis;
                    const previousPromptSettled = yield* Deferred.isDone(context.promptWireSettled);
                    // Defer ordinal allocation to dispatch time inside `createSteerPromptRunner`
                    // so a steer waiting behind an earlier retry gate never receives a lower ordinal.
                    if (trackSteer && context.steerBoundary !== undefined) {
                      const existingReply = lastAssistantReply(context);
                      const decision = context.steerBoundary.onSteerQueued({
                        previousPromptSettled: previousPromptSettled || wasPromptSettled,
                        hasPendingSteers: context.pendingPromptSteers.length > 0,
                        hasAssistantReply:
                          existingReply !== null &&
                          existingReply.finalAnswer !== true &&
                          existingReply.text.trim().length > 0,
                      });
                      if (decision === "finalize_prior_reply" && existingReply !== null) {
                        // Close and mark the finished prior reply before the steer prompt launches
                        // so an immediate steer chunk cannot merge into the previous segment.
                        yield* finalizePreSteerReply(context, existingReply);
                      } else if (decision === "defer") {
                        const steerDeliveryGeneration = yield* Ref.get(sessionDeliveryGeneration);
                        const recordSteerAppContext = recordPromptDeliveryOnce(
                          context,
                          null,
                          steerAppContext,
                        );
                        pendingSteer = {
                          messageId: turnInput.message.messageId,
                          prompt: steerPrompt,
                          appContext: steerAppContext,
                          recordAppContextDelivery: Effect.gen(function* () {
                            if (
                              (yield* Ref.get(sessionDeliveryGeneration)) !==
                              steerDeliveryGeneration
                            ) {
                              return;
                            }
                            yield* recordSteerAppContext;
                          }),
                          rollbackAppContext: () =>
                            rollbackOfferedAppContext(context, steerAppContext),
                          expectedUserInputOrdinal: 0,
                          resendGeneration: 0,
                          dispatched,
                          attemptDispatched: null,
                          pendingEmitted: false,
                          deliveryConfirmed: false,
                          deliveryConfirmedAt: null,
                          deleteAttemptedUncertain: false,
                          uncertainDeleteNativeMessageId: null,
                          released: false,
                        };
                        context.pendingPromptSteers.push(pendingSteer);
                        yield* ensureSteerDeliveryPoll(context, generation);
                      }
                    }
                    if (previousPromptSettled) {
                      context.promptWireSettled = yield* Deferred.make<void, never>();
                      context.promptDispatched = yield* Deferred.make<void, never>();
                    }
                    context.inactivityOutcomeCheck = checkPromptOutcome;
                    context.inactivityPromptIsInitial = overridePrompt?.promptParts != null;
                    if (promptInactivityTimeoutMillis !== undefined) {
                      const watchdog = context.inactivityWatchdog;
                      // Replacing an unsettled prompt does not record provider progress.
                      if (watchdog === undefined || previousPromptSettled) {
                        if (watchdog !== undefined) {
                          yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
                        }
                        context.lastBackgroundProgressTokens = (yield* readPromptBackgroundActivity(
                          context.nativeThreadId,
                        ))?.progressTokens;
                        context.inactivityWatchdog = yield* watchPromptInactivity(
                          context,
                          generation,
                          promptInactivityTimeoutMillis,
                          context.promptDispatched,
                        ).pipe(Effect.forkIn(sessionScope));
                      }
                    }
                    const releasedForSteer = context.foregroundIdle;
                    // Once the open prompt has settled, the steer goes out as a plain prompt.
                    const steerMeta = previousPromptSettled ? undefined : flavor.steerPromptMeta;
                    const trackedSteer = pendingSteer;
                    const mySequence = context.promptSequence + 1;
                    const trackedSteers = trackedSteer === undefined ? [] : [trackedSteer];
                    const resendGenerations = new Map<PendingPromptSteer, number>(
                      trackedSteer === undefined
                        ? []
                        : [[trackedSteer, trackedSteer.resendGeneration]],
                    );
                    const untrackedOrdinal = {
                      value: 0,
                      ...(replacesAbsentPrompt ? { replacesAbsentPrompt: true } : {}),
                    };
                    untrackedOrdinalRef = untrackedOrdinal;
                    const runner = createSteerPromptRunner({
                      context,
                      generation,
                      sequence: mySequence,
                      released: releasedForSteer,
                      dispatched,
                      trackedSteers,
                      resendGenerations,
                      untrackedOrdinal,
                      abortWhenSuperseded: !trackSteer,
                    });
                    const abandonSteer = Effect.gen(function* () {
                      if (
                        context.finalized ||
                        mySequence <= context.steerNowCancelledUpToSequence ||
                        !runner.isStillOwned()
                      ) {
                        return;
                      }
                      if (trackedSteer !== undefined) {
                        const idx = context.pendingPromptSteers.indexOf(trackedSteer);
                        if (idx !== -1) {
                          context.pendingPromptSteers.splice(idx, 1);
                          if (trackedSteer.expectedUserInputOrdinal > 0) {
                            const removed = trackedSteer.expectedUserInputOrdinal;
                            trackedSteer.expectedUserInputOrdinal = 0;
                            compactRemovedSteerOrdinals(context, [removed]);
                          }
                        }
                        trackedSteer.rollbackAppContext();
                        if (yield* Deferred.isDone(trackedSteer.dispatched)) {
                          if (trackedSteer.released) {
                            trackedSteer.released = false;
                            trackedSteer.pendingEmitted = false;
                          }
                          yield* emitPendingSteer(context, trackedSteer);
                        }
                      } else if (yield* Deferred.isDone(dispatched)) {
                        if (untrackedOrdinal.value > 0) {
                          const removed = untrackedOrdinal.value;
                          untrackedOrdinal.value = 0;
                          if (
                            untrackedOrdinal.replacesAbsentPrompt === true &&
                            context.absentPromptUserInputs > 0
                          ) {
                            context.absentPromptUserInputs -= 1;
                          }
                          compactRemovedSteerOrdinals(context, [removed]);
                        }
                        yield* emitSteerStatus(context, turnInput.message.messageId, "pending");
                      }
                    });
                    yield* followPrompt(
                      context,
                      (superseded) =>
                        sendPromptWhenIdle(
                          context,
                          () =>
                            runner
                              .runWithRetry({
                                prompt: steerPrompt,
                                ...(steerMeta === undefined ? {} : { _meta: steerMeta }),
                              })
                              .pipe(
                                // The turn ended before it took the steer, so it starts the next
                                // prompt, unless Stop or a later steer came first.
                                Effect.catchIf(
                                  (error) =>
                                    steerMeta !== undefined &&
                                    error._tag === "AcpRequestError" &&
                                    error.code === -32600 &&
                                    !context.interrupted &&
                                    !context.finalized &&
                                    mySequence > context.steerNowCancelledUpToSequence &&
                                    runner.isStillOwned() &&
                                    !superseded(),
                                  () => runner.runWithRetry({ prompt: steerPrompt }),
                                ),
                                Effect.tapError(() =>
                                  trackedSteer !== undefined
                                    ? runRuntimeCallbackAtGeneration(
                                        generation,
                                        Effect.gen(function* () {
                                          if (
                                            mySequence <= context.steerNowCancelledUpToSequence ||
                                            !runner.isStillOwned()
                                          ) {
                                            return;
                                          }
                                          runner.clearLastAttempt();
                                          // Output from an earlier reply may have released this steer
                                          // while its rejected RPC was in flight: revert it to pending
                                          // so a retry or failed settlement still accounts for it.
                                          if (
                                            context.finalized ||
                                            superseded() ||
                                            !trackedSteer.released
                                          )
                                            return;
                                          trackedSteer.released = false;
                                          trackedSteer.pendingEmitted = false;
                                          if (!context.pendingPromptSteers.includes(trackedSteer)) {
                                            context.pendingPromptSteers.push(trackedSteer);
                                          }
                                          yield* emitPendingSteer(context, trackedSteer);
                                        }),
                                      )
                                    : Effect.void,
                                ),
                              ),
                          superseded,
                        ).pipe(
                          Effect.tapError(() =>
                            trackSteer && context.steerBoundary !== undefined && superseded()
                              ? runRuntimeCallbackAtGeneration(generation, abandonSteer)
                              : Effect.void,
                          ),
                        ),
                      {
                        generation,
                        checkPromptOutcome,
                        promptParts: overridePrompt?.promptParts ?? null,
                        promptBlocks: steerPrompt,
                        appContext: steerAppContext,
                        compactSession: undefined,
                        ownsSteers: runner.isStillOwned,
                        hasTrackedSteers: trackedSteer !== undefined,
                        ...(trackSteer ? { onBlockedSteerExhausted: () => abandonSteer } : {}),
                      },
                    ).pipe(
                      // Resolve `steerSettled` if the prompt exits without ever reaching the wire.
                      Effect.ensuring(Deferred.succeed(steerSettled, undefined)),
                      Effect.forkIn(sessionScope),
                    );
                    if (trackSteer) {
                      yield* cancelOutcomeResume(context);
                    } else {
                      context.outcomeResumeFiber = undefined;
                    }
                    yield* Deferred.succeed(released, undefined);
                    return { _tag: "Steered" as const };
                  }),
                );
                const steeredOutcome = Option.getOrUndefined(steered);
                if (steeredOutcome?._tag === "Superseded") {
                  return { _tag: "Superseded" as const };
                }
                if (steeredOutcome === undefined || steeredOutcome._tag === "Stopped") {
                  return { _tag: "Done" as const, fiber: undefined };
                }
                if (steeredOutcome._tag === "RetryGate") {
                  return {
                    _tag: "RetryGate" as const,
                    gate: steeredOutcome.gate,
                    completed: context.completed,
                  };
                }
                if (steeredOutcome._tag === "Declined") {
                  return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: turnInput.providerTurnId,
                  });
                }
                const promptDispatched = context.promptDispatched;
                // The provider prompt lives on if its caller stops waiting for dispatch.
                const fiber = yield* Effect.raceFirst(
                  Deferred.await(dispatched).pipe(Effect.as(true)),
                  Effect.raceFirst(
                    Deferred.await(steerSettled).pipe(
                      Effect.flatMap(() =>
                        pendingSteer !== undefined && pendingSteer.resendGeneration > 0
                          ? Effect.raceFirst(
                              Deferred.await(dispatched).pipe(Effect.as(true)),
                              Deferred.await(context.completed).pipe(
                                Effect.andThen(Deferred.isDone(dispatched)),
                              ),
                            )
                          : Deferred.isDone(dispatched),
                      ),
                    ),
                    Deferred.await(context.completed).pipe(
                      Effect.andThen(Deferred.isDone(dispatched)),
                    ),
                  ),
                ).pipe(
                  Effect.tap((accepted) =>
                    Effect.gen(function* () {
                      if (accepted) yield* Deferred.succeed(promptDispatched, undefined);
                      if (
                        pendingSteer === undefined &&
                        (accepted || untrackedOrdinalRef === undefined)
                      )
                        return;
                      const steer = pendingSteer;
                      const ordinalRef = untrackedOrdinalRef;
                      yield* runRuntimeCallbackAtGeneration(
                        generation,
                        Effect.gen(function* () {
                          if (!accepted) {
                            if (steer !== undefined) {
                              if (steer.resendGeneration > 0) return;
                              const idx = context.pendingPromptSteers.indexOf(steer);
                              if (idx !== -1) {
                                context.pendingPromptSteers.splice(idx, 1);
                                if (steer.expectedUserInputOrdinal > 0) {
                                  const removed = steer.expectedUserInputOrdinal;
                                  steer.expectedUserInputOrdinal = 0;
                                  compactRemovedSteerOrdinals(context, [removed]);
                                }
                              }
                              steer.rollbackAppContext();
                            } else if (ordinalRef !== undefined && ordinalRef.value > 0) {
                              const removed = ordinalRef.value;
                              ordinalRef.value = 0;
                              compactRemovedSteerOrdinals(context, [removed]);
                            }
                            return;
                          }
                          if (
                            steer !== undefined &&
                            !context.finalized &&
                            context.pendingPromptSteers.includes(steer)
                          ) {
                            yield* emitPendingSteer(context, steer);
                          }
                        }),
                      );
                    }),
                  ),
                  Effect.forkIn(sessionScope),
                );
                return {
                  _tag: "Done" as const,
                  fiber,
                  awaitsRead:
                    pendingSteer !== undefined && context.steerDeliveryWatcher !== undefined,
                };
              }),
            );
            if (attempt._tag === "Superseded") {
              return;
            }
            if (attempt._tag === "RetryGate") {
              yield* Effect.raceFirst(
                Deferred.await(attempt.gate),
                Deferred.await(attempt.completed),
              );
              continue;
            }
            dispatch = attempt.fiber;
            awaitsRead = attempt.awaitsRead === true;
            break;
          }
          if (dispatch === undefined || !(yield* Fiber.join(dispatch))) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Provider turn ${turnInput.providerTurnId} ended before it could be steered.`,
            });
          }
          return awaitsRead ? ({ awaitsRead: true } as const) : undefined;
        });

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* continuationPermit.withPermit(
              Effect.gen(function* () {
                yield* Ref.set(continuationClosed, true);
                yield* Ref.update(continuationGeneration, (value) => value + 1);
              }),
            );
            yield* closeActiveReplacementScopes;
            // A session released mid-prompt (worktree handoff) never sees its prompt settle.
            const openTurn = yield* Ref.get(activeTurn);
            if (openTurn !== null && !openTurn.finalized) {
              openTurn.interrupted = true;
              yield* finalizeTurn(openTurn, "interrupted");
            }
            const requests = [...(yield* Ref.get(pendingRuntimeRequests)).values()];
            yield* Effect.forEach(
              requests,
              (request) =>
                request.type === "approval"
                  ? Deferred.succeed(request.decision, "cancel").pipe(Effect.ignore)
                  : Deferred.succeed(request.answers, null).pipe(Effect.ignore),
              { discard: true },
            );
            const closingError = new EffectAcpErrors.AcpTransportError({
              detail: "The ACP session closed before its admitted response reached the transport",
              cause: "ACP session transport closed",
            });
            yield* Effect.forEach(
              requests,
              (request) => Deferred.fail(request.nativeResponseAcknowledgement, closingError),
              { discard: true },
            );
            const transportHadOutstandingResponses = yield* closeNativeTransport;
            const sessionCapabilities =
              started.initializeResult.agentCapabilities?.sessionCapabilities;
            if (sessionCapabilities?.close != null) {
              yield* runtimeTransitionPermit.withPermitsIfAvailable(1)(
                Effect.gen(function* () {
                  const teardownState = yield* Ref.get(runtimeTeardownState);
                  const restartRequired = yield* Ref.get(runtimeRestartRequired);
                  if (
                    teardownState._tag === "Idle" &&
                    !restartRequired &&
                    !transportHadOutstandingResponses
                  ) {
                    // Finalizers can't be interrupted, so an agent that never
                    // answers would keep its process and this scope open.
                    yield* runtime
                      .closeSession()
                      .pipe(Effect.timeoutOption("10 seconds"), Effect.ignore);
                  }
                }),
              );
            }
            if (flavor.assertComplete !== undefined) {
              yield* flavor.assertComplete.pipe(Effect.orDie);
            }
            yield* closeActiveReplacementScopes;
            if (runtimeScope !== undefined) {
              yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
            }
          }),
        );

        const sessionRuntime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: options.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            return providerSession;
          },
          canResumeAfterRestart: canLoadSession || canResumeSession,
          ...(flavor.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: flavor.idleTimeoutMs }),
          events: Stream.fromEffectRepeat(Queue.take(events)),
          runsAsNativeCommand: (message, context) => {
            // The adapter compacts the session itself, whatever the agent advertises.
            if (compactsContext && isCompactCommand(message)) return true;
            const sessionId = Ref.getUnsafe(activeSessionId);
            // History met an earlier catalog, so only a turn reads the current one.
            const advertisedCommands =
              sessionId === null || context === undefined
                ? undefined
                : SubscriptionRef.getUnsafe(advertisedCommandNames).get(sessionId);
            return flavor.runsAsNativeCommand === undefined
              ? runsAsAdvertisedCommand(message.text, advertisedCommands)
              : flavor.runsAsNativeCommand(
                  message,
                  context === undefined
                    ? undefined
                    : {
                        cwd: context.cwd ?? input.runtimePolicy.cwd ?? process.cwd(),
                        advertisedCommands,
                      },
                );
          },
          ...(flavor.getModelContextWindow === undefined
            ? {}
            : {
                getModelContextWindow: (selection) => {
                  const session = Ref.getUnsafe(activeSessionSetup);
                  return session === null
                    ? undefined
                    : flavor.getModelContextWindow?.(selection, session);
                },
              }),
          hasPendingBackgroundWork: pendingBackgroundWork,
          ...(flavor.holdsIdleRelease === undefined
            ? {}
            : {
                holdsIdleRelease: Effect.gen(function* () {
                  if (
                    (yield* Ref.get(runtimeRestartRequired)) ||
                    (yield* Ref.get(stoppedRunQuarantine))
                  ) {
                    return false;
                  }
                  const sessionId = yield* Ref.get(activeSessionId);
                  if (sessionId === null) return false;
                  return yield* flavor.holdsIdleRelease!(sessionId, runtimeStartedAt).pipe(
                    Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                    Effect.orElseSucceed(() => false),
                  );
                }),
              }),
          ...(flavor.backgroundTasksEndWithProcess === true
            ? { backgroundTasksEndWithProcess: true as const }
            : {}),
          ...(flavor.canReuseContextUsage === undefined
            ? {}
            : { canReuseContextUsage: flavor.canReuseContextUsage }),
          ...(flavor.normalizeThreadLoadModelSelection === undefined
            ? {}
            : { normalizeThreadLoadModelSelection: flavor.normalizeThreadLoadModelSelection }),
          // Root-subscription probe: only Onicode's own trailing transcript reads. Replacement checks
          // (includeSubagents) keep the session-wide answer they used before this probe existed.
          hasPendingBackgroundWorkForThread: (providerThread, options) =>
            options?.includeSubagents === true
              ? pendingBackgroundWork
              : Effect.sync(() =>
                  [...trailingTranscriptDrains].some(
                    (subagent) =>
                      subagent.rootSessionId === providerThread.nativeThreadRef?.nativeId,
                  ),
                ),
          ensureThread: Effect.fn("AcpAdapter.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput) {
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  if (threadInput.forceNewNativeThread) {
                    const currentTurn = yield* Ref.get(activeTurn);
                    const pendingWork = yield* (
                      sessionRuntime.hasPendingBackgroundWork ?? Effect.succeed(false)
                    );
                    if (currentTurn !== null || pendingWork)
                      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail:
                          "Cannot replace ACP session while a turn or background work is active",
                      });
                    yield* awaitRuntimeTeardown();
                    const previousItemIdentityVersion = itemIdentityVersion;
                    itemIdentityVersion = 2;
                    prepareTerminalEnvironment(yield* readMcpContext(threadInput.threadId));
                    yield* startFreshSession(threadInput.threadId).pipe(
                      Effect.tapError(() =>
                        Effect.sync(() => {
                          itemIdentityVersion = previousItemIdentityVersion;
                        }),
                      ),
                    );
                  }
                  const now = yield* DateTime.now;
                  const sessionId = yield* Ref.get(activeSessionId);
                  if (sessionId === null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "ACP runtime did not produce a session id",
                    });
                  }
                  const created = makeProviderThread({
                    driver,
                    providerInstanceId: options.instanceId,
                    idAllocator,
                    appThreadId: threadInput.threadId,
                    providerSessionId: input.providerSessionId,
                    nativeThreadId: sessionId,
                    ...(itemIdentityVersion === undefined ? {} : { itemIdentityVersion }),
                    now,
                  });
                  const replayedUsage = (yield* Ref.get(contextUsageBySessionId)).get(sessionId);
                  const contextUsage =
                    replayedUsage === undefined
                      ? null
                      : yield* withModelContextWindow(sessionId, replayedUsage);
                  if (contextUsage !== null) {
                    yield* Ref.update(contextUsageBySessionId, (current) =>
                      new Map(current).set(sessionId, contextUsage),
                    );
                  }
                  const providerThread =
                    threadInput.existingProviderThread !== undefined
                      ? {
                          ...created,
                          id: threadInput.existingProviderThread.id,
                          ...(threadInput.forceNewNativeThread ? {} : { contextUsage }),
                        }
                      : { ...created, contextUsage };
                  yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                    new Map(current).set(sessionId, providerThread),
                  );
                  return providerThread;
                }),
              );
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("AcpAdapter.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly modelSelection?: ModelSelection;
              readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
            }) {
              if (threadInput.providerThread.status === "error") {
                // A broken turn left this native history unusable; the caller recovers in a fresh session.
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: "The native session history is unusable.",
                });
              }
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  const sessionId = yield* nativeThreadId(driver, threadInput.providerThread);
                  yield* failInitialSessionActivation(sessionId);
                  const previousItemIdentityVersion = itemIdentityVersion;
                  useProviderThreadIdentity(threadInput.providerThread);
                  const restorePreviousItemIdentity = Effect.sync(() => {
                    itemIdentityVersion = previousItemIdentityVersion;
                  });
                  const restartAfterInterrupt = yield* restartRuntimeAfterTeardownIfRequired(
                    threadInput.providerThread.appThreadId,
                    sessionId,
                  ).pipe(Effect.tapError(() => restorePreviousItemIdentity));
                  if ((yield* Ref.get(activeSessionId)) !== sessionId || restartAfterInterrupt) {
                    yield* Ref.set(snapshot, emptySnapshotState());
                    const activated = yield* activateSession(
                      sessionId,
                      threadInput.providerThread.appThreadId,
                      restartAfterInterrupt,
                    ).pipe(Effect.tapError(() => restorePreviousItemIdentity));
                    yield* Ref.set(activeSessionId, activated.sessionId);
                    yield* Ref.set(loadingSessionId, null);
                    yield* setActiveSessionSetup(activated);
                    const nextSelection = threadInput.modelSelection ?? input.modelSelection;
                    const nextRuntimePolicy = threadInput.runtimePolicy ?? input.runtimePolicy;
                    yield* configureSession(activated, nextSelection, nextRuntimePolicy).pipe(
                      Effect.onError(() => Ref.set(activeSessionId, null)),
                    );
                    yield* Ref.set(activeSelection, nextSelection);
                    yield* Ref.set(activeInteractionMode, nextRuntimePolicy.interactionMode);
                  }
                  const now = yield* DateTime.now;
                  const resumed = {
                    ...threadInput.providerThread,
                    providerSessionId: input.providerSessionId,
                    status: "idle" as const,
                    updatedAt: now,
                  };
                  // Known before its first turn, so a compaction while idle saves its record's drop.
                  yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                    current.has(sessionId) ? current : new Map(current).set(sessionId, resumed),
                  );
                  const recorded = resumed.nativeMetadata;
                  if (
                    recorded?.acpDelivered === undefined ||
                    !(yield* Ref.get(compactedSinceRecord)).has(sessionId)
                  ) {
                    return resumed;
                  }
                  yield* dropDeliveryRecord(sessionId);
                  return {
                    ...resumed,
                    nativeMetadata:
                      (yield* Ref.get(nativeMetadataBySessionId)).get(sessionId) ??
                      resumed.nativeMetadata,
                  };
                }),
              );
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          startTurn,
          ...(compactsContext
            ? {
                compactThread: Effect.fn("AcpAdapter.compactThread")(function* (
                  turnInput: ProviderAdapter.ProviderAdapterTurnInput,
                ) {
                  return yield* startTurn({
                    ...turnInput,
                    message: { ...turnInput.message, text: "/compact" },
                  });
                }),
              }
            : {}),
          ...(flavor.onSteerNow === undefined
            ? {}
            : {
                sendSteerNow: Effect.fn("AcpAdapter.sendSteerNow")(function* (turnInput: {
                  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
                  readonly messageId: MessageId;
                }) {
                  const generation = yield* Ref.get(runtimeCallbackGeneration);
                  yield* Effect.acquireUseRelease(
                    runRuntimeCallbackAtGeneration(
                      generation,
                      Effect.gen(function* () {
                        const current = yield* Ref.get(activeTurn);
                        if (
                          current === null ||
                          current.finalized ||
                          current.interrupted ||
                          current.steerNowInFlight ||
                          current.providerTurnId !== turnInput.providerTurnId ||
                          !current.pendingPromptSteers.some(
                            (steer) => steer.messageId === turnInput.messageId,
                          )
                        ) {
                          return undefined;
                        }
                        current.steerNowInFlight = true;
                        return current;
                      }),
                    ).pipe(Effect.map(Option.getOrUndefined)),
                    (context) =>
                      context === undefined
                        ? Effect.void
                        : Effect.gen(function* () {
                            // Untraced: called inside AcpAdapter.sendSteerNow's span.
                            const readBackgroundSnapshot = Effect.fnUntraced(function* (
                              turn: ActiveAcpTurn,
                            ): Effect.fn.Return<AcpSteerNowBackgroundSnapshot> {
                              const backgroundToolCallIds = new Set<string>(
                                turn.unawaitedToolCallIds,
                              );
                              for (const [
                                taskId,
                                toolCallId,
                              ] of turn.toolCallIdsByBackgroundTaskId) {
                                if (
                                  turn.backgroundCommands.has(taskId) ||
                                  turn.persistentBackgroundTaskIds.has(taskId)
                                ) {
                                  backgroundToolCallIds.add(toolCallId);
                                }
                              }
                              let hasDetachedBackgroundWork = false;
                              for (const [taskId, detachedTurn] of yield* Ref.get(
                                detachedBackgroundCommands,
                              )) {
                                if (detachedTurn.nativeThreadId !== turn.nativeThreadId) continue;
                                const toolCallId =
                                  detachedTurn.toolCallIdsByBackgroundTaskId.get(taskId);
                                const tool =
                                  toolCallId === undefined
                                    ? undefined
                                    : detachedTurn.tools.get(toolCallId);
                                const status =
                                  tool === undefined ? undefined : toolStatus(tool.status);
                                if (status === "pending" || status === "running") {
                                  hasDetachedBackgroundWork = true;
                                  if (toolCallId !== undefined) {
                                    backgroundToolCallIds.add(toolCallId);
                                  }
                                }
                              }
                              for (const [toolCallId, detachedTurn] of yield* Ref.get(
                                detachedUnawaitedTools,
                              )) {
                                if (detachedTurn.nativeThreadId !== turn.nativeThreadId) continue;
                                const tool = detachedTurn.tools.get(toolCallId);
                                const status =
                                  tool === undefined ? undefined : toolStatus(tool.status);
                                if (status === "pending" || status === "running") {
                                  hasDetachedBackgroundWork = true;
                                  backgroundToolCallIds.add(toolCallId);
                                }
                              }
                              const subagentToolCallIds = new Set<string>(turn.subagents.keys());
                              const carryover = yield* Ref.get(carryoverSubagents);
                              let hasCarryoverSubagentWork = false;
                              if (
                                carryover !== null &&
                                carryover.sessionId === turn.nativeThreadId
                              ) {
                                for (const subagent of carryover.subagents) {
                                  if (acpSubagentHasPendingBackgroundWork(subagent)) {
                                    hasCarryoverSubagentWork = true;
                                    const nativeId = subagent.task.nativeTaskRef?.nativeId;
                                    if (nativeId !== undefined && nativeId !== null) {
                                      subagentToolCallIds.add(nativeId);
                                    }
                                  }
                                }
                              }
                              const hasPendingUserRequest = [
                                ...(yield* Ref.get(pendingRuntimeRequests)).values(),
                              ].some((pending) => pending.sessionId === turn.nativeThreadId);
                              const hasBackgroundWork =
                                hasSurvivingBackgroundWork(turn) ||
                                hasDetachedBackgroundWork ||
                                hasCarryoverSubagentWork ||
                                (yield* Ref.get(runningBackgroundTaskIds)).size > 0 ||
                                (flavor.wakeOnDetachedRequest === true && agentRequests.size > 0) ||
                                turn.awaitingBackgroundHydration.size > 0 ||
                                turn.pendingInjectedReport.size > 0;
                              return {
                                hasBackgroundWork,
                                hasPendingUserRequest,
                                backgroundToolCallIds,
                                subagentToolCallIds,
                              };
                            });

                            const getBackgroundState: Effect.Effect<AcpSteerNowBackgroundSnapshot> =
                              runRuntimeCallbackAtGeneration(
                                generation,
                                Effect.gen(function* () {
                                  const current = yield* Ref.get(activeTurn);
                                  return current === null
                                    ? {
                                        hasBackgroundWork: false,
                                        hasPendingUserRequest: false,
                                        backgroundToolCallIds: new Set<string>(),
                                        subagentToolCallIds: new Set<string>(),
                                      }
                                    : yield* readBackgroundSnapshot(current);
                                }),
                              ).pipe(
                                Effect.map((result) =>
                                  Option.getOrElse(result, () => ({
                                    hasBackgroundWork: false,
                                    hasPendingUserRequest: false,
                                    backgroundToolCallIds: new Set<string>(),
                                    subagentToolCallIds: new Set<string>(),
                                  })),
                                ),
                              );

                            const selectDeletedSteers = (
                              groups: ReadonlyArray<ReadonlyArray<PendingPromptSteer>>,
                              selection:
                                | {
                                    readonly totalFound: number;
                                    readonly deletedIndices: ReadonlyArray<number>;
                                  }
                                | undefined,
                            ): ReadonlyArray<PendingPromptSteer> => {
                              if (selection === undefined) return groups.flat();
                              if (selection.totalFound !== groups.length) return [];
                              const deletedSet = new Set(selection.deletedIndices);
                              const selected: Array<PendingPromptSteer> = [];
                              for (let index = 0; index < groups.length; index += 1) {
                                if (deletedSet.has(index)) {
                                  selected.push(...groups[index]!);
                                }
                              }
                              return selected;
                            };

                            const combinePrompts = (
                              steers: ReadonlyArray<PendingPromptSteer>,
                            ): ReadonlyArray<EffectAcpSchema.ContentBlock> => {
                              if (steers.length === 1) return steers[0]!.prompt;
                              const blocks: Array<EffectAcpSchema.ContentBlock> = [];
                              for (let index = 0; index < steers.length; index += 1) {
                                if (index > 0) blocks.push({ type: "text", text: "\n\n" });
                                blocks.push(...steers[index]!.prompt);
                              }
                              return blocks;
                            };

                            // Untraced: called inside AcpAdapter.sendSteerNow's span.
                            const launchCombinedResend = Effect.fnUntraced(function* (
                              current: ActiveAcpTurn,
                              toResend: ReadonlyArray<PendingPromptSteer>,
                              options: {
                                readonly asMidTurnSteer: boolean;
                                readonly bypassSteerNowGate: Deferred.Deferred<void, never>;
                              },
                            ) {
                              const appliedModel =
                                (yield* Ref.get(activeSelection))?.model ??
                                current.input.modelSelection.model;
                              const checkPromptOutcome =
                                watchPromptOutcome === undefined
                                  ? undefined
                                  : yield* watchPromptOutcome(
                                      current.nativeThreadId,
                                      current.turnOutcomeCheck,
                                      appliedModel,
                                    );
                              const resendDispatched = yield* Deferred.make<void, never>();
                              const resendFinished = yield* Deferred.make<void, never>();
                              const combinedPrompt = combinePrompts(toResend);
                              const combinedAppContext = mergePromptAppContexts(toResend);
                              const toResendSet = new Set(toResend);
                              const resendMeta = options.asMidTurnSteer
                                ? flavor.steerPromptMeta
                                : undefined;
                              const launched = yield* runRuntimeCallbackAtGeneration(
                                generation,
                                Effect.gen(function* () {
                                  current.steerNowCancelling = false;
                                  current.completedPreSteerStep = null;
                                  current.preSteerToolBoundaryPassed = false;
                                  if (current.finalized) return undefined;
                                  if (current.interrupted) {
                                    if (
                                      !hasActiveNativePromptUpTo(current, current.promptSequence)
                                    ) {
                                      yield* finalizeTurn(current, "interrupted");
                                    }
                                    return undefined;
                                  }
                                  const deliveredNow =
                                    current.steerDeliveryWatcher === undefined
                                      ? undefined
                                      : yield* current.steerDeliveryWatcher.readDeliveredCount;
                                  // Compact out old deduplicated ordinals of the deleted steers before
                                  // assigning one shared ordinal for the combined resent prompt.
                                  compactRemovedSteerOrdinals(
                                    current,
                                    toResend.map((steer) => steer.expectedUserInputOrdinal),
                                    toResendSet,
                                  );
                                  if (deliveredNow !== undefined) {
                                    yield* syncSteerDelivery(current);
                                  }
                                  const nextOrdinal =
                                    Math.max(current.sentSteerUserInputCount, deliveredNow ?? 0) +
                                    1;
                                  current.sentSteerUserInputCount = nextOrdinal;
                                  const resendGenerations = new Map<PendingPromptSteer, number>();
                                  for (const steer of toResend) {
                                    steer.expectedUserInputOrdinal = nextOrdinal;
                                    steer.attemptDispatched = null;
                                    steer.deleteAttemptedUncertain = false;
                                    steer.uncertainDeleteNativeMessageId = null;
                                    resendGenerations.set(steer, steer.resendGeneration);
                                  }
                                  current.turnOutcomeCheck ??= checkPromptOutcome;
                                  const released = current.foregroundIdle;
                                  current.foregroundIdle = yield* Deferred.make<void>();
                                  current.promptSettled = false;
                                  current.promptSettledStatus = null;
                                  current.backgroundFinalizeGeneration += 1;
                                  yield* cancelUnsettledReplyVerification(current);
                                  current.promptSentAt = yield* Clock.currentTimeMillis;
                                  const previousWireSettled = yield* Deferred.isDone(
                                    current.promptWireSettled,
                                  );
                                  if (!options.asMidTurnSteer || previousWireSettled) {
                                    current.promptWireSettled = yield* Deferred.make<void, never>();
                                    current.promptDispatched = yield* Deferred.make<void, never>();
                                  }
                                  const promptDispatched = current.promptDispatched;
                                  current.inactivityOutcomeCheck = checkPromptOutcome;
                                  current.inactivityPromptIsInitial = false;
                                  if (promptInactivityTimeoutMillis !== undefined) {
                                    const watchdog = current.inactivityWatchdog;
                                    if (
                                      watchdog === undefined ||
                                      !options.asMidTurnSteer ||
                                      previousWireSettled
                                    ) {
                                      if (watchdog !== undefined) {
                                        yield* Fiber.interrupt(watchdog).pipe(
                                          Effect.forkDetach,
                                          Effect.asVoid,
                                        );
                                      }
                                      current.lastBackgroundProgressTokens =
                                        (yield* readPromptBackgroundActivity(
                                          current.nativeThreadId,
                                        ))?.progressTokens;
                                      current.inactivityWatchdog = yield* watchPromptInactivity(
                                        current,
                                        generation,
                                        promptInactivityTimeoutMillis,
                                        promptDispatched,
                                      ).pipe(Effect.forkIn(sessionScope));
                                    }
                                  }
                                  const releasedForSteer = current.foregroundIdle;
                                  const resendSequence = current.promptSequence + 1;
                                  const runner = createSteerPromptRunner({
                                    context: current,
                                    generation,
                                    sequence: resendSequence,
                                    released: releasedForSteer,
                                    dispatched: resendDispatched,
                                    trackedSteers: toResend,
                                    resendGenerations,
                                    bypassSteerNowGate: options.bypassSteerNowGate,
                                  });
                                  const abandonResentSteers = Effect.gen(function* () {
                                    if (
                                      current.finalized ||
                                      resendSequence <= current.steerNowCancelledUpToSequence ||
                                      !runner.isStillOwned()
                                    ) {
                                      return;
                                    }
                                    const removedOrdinals: Array<number> = [];
                                    for (const steer of toResend) {
                                      if (steer.resendGeneration !== resendGenerations.get(steer)) {
                                        continue;
                                      }
                                      const idx = current.pendingPromptSteers.indexOf(steer);
                                      if (idx !== -1) {
                                        current.pendingPromptSteers.splice(idx, 1);
                                        if (steer.expectedUserInputOrdinal > 0) {
                                          removedOrdinals.push(steer.expectedUserInputOrdinal);
                                          steer.expectedUserInputOrdinal = 0;
                                        }
                                      }
                                      steer.rollbackAppContext();
                                      if (yield* Deferred.isDone(steer.dispatched)) {
                                        if (steer.released) {
                                          steer.released = false;
                                          steer.pendingEmitted = false;
                                        }
                                        yield* emitPendingSteer(current, steer);
                                      }
                                    }
                                    if (removedOrdinals.length > 0) {
                                      compactRemovedSteerOrdinals(current, removedOrdinals);
                                    }
                                  });
                                  yield* followPrompt(
                                    current,
                                    (superseded) =>
                                      sendPromptWhenIdle(
                                        current,
                                        () =>
                                          runner
                                            .runWithRetry({
                                              prompt: combinedPrompt,
                                              ...(resendMeta === undefined
                                                ? {}
                                                : { _meta: resendMeta }),
                                            })
                                            .pipe(
                                              Effect.catchIf(
                                                (error) =>
                                                  resendMeta !== undefined &&
                                                  error._tag === "AcpRequestError" &&
                                                  error.code === -32600 &&
                                                  !current.interrupted &&
                                                  !current.finalized &&
                                                  resendSequence >
                                                    current.steerNowCancelledUpToSequence &&
                                                  runner.isStillOwned() &&
                                                  !superseded(),
                                                () =>
                                                  runner.runWithRetry({ prompt: combinedPrompt }),
                                              ),
                                              Effect.tapError(() =>
                                                runRuntimeCallbackAtGeneration(
                                                  generation,
                                                  Effect.sync(() => {
                                                    if (
                                                      resendSequence <=
                                                      current.steerNowCancelledUpToSequence
                                                    ) {
                                                      return;
                                                    }
                                                    runner.clearLastAttempt();
                                                  }),
                                                ),
                                              ),
                                            ),
                                        superseded,
                                      ).pipe(
                                        Effect.tapError(() =>
                                          superseded()
                                            ? runRuntimeCallbackAtGeneration(
                                                generation,
                                                abandonResentSteers,
                                              )
                                            : Effect.void,
                                        ),
                                        Effect.ensuring(
                                          Deferred.succeed(resendFinished, undefined),
                                        ),
                                      ),
                                    {
                                      generation,
                                      checkPromptOutcome,
                                      promptParts: null,
                                      promptBlocks: combinedPrompt,
                                      appContext: combinedAppContext,
                                      compactSession: undefined,
                                      ownsSteers: runner.isStillOwned,
                                      hasTrackedSteers: true,
                                      ...(options.asMidTurnSteer
                                        ? { onBlockedSteerExhausted: () => abandonResentSteers }
                                        : {}),
                                    },
                                  ).pipe(Effect.forkIn(sessionScope));
                                  yield* cancelOutcomeResume(current);
                                  yield* Deferred.succeed(released, undefined);
                                  yield* ensureSteerDeliveryPoll(current, generation);
                                  return promptDispatched;
                                }),
                              );
                              const promptDispatched = Option.getOrUndefined(launched);
                              if (promptDispatched === undefined) return;
                              yield* Effect.raceFirst(
                                Deferred.await(resendDispatched).pipe(
                                  Effect.andThen(Deferred.succeed(promptDispatched, undefined)),
                                  Effect.andThen(
                                    Effect.forEach(
                                      toResend,
                                      (steer) => Deferred.succeed(steer.dispatched, undefined),
                                      { discard: true },
                                    ),
                                  ),
                                ),
                                Effect.raceFirst(
                                  Deferred.await(resendFinished),
                                  Deferred.await(current.completed),
                                ),
                              );
                            });

                            const cancelPromptAndResendPendingSteers = (
                              beforeCancel: (
                                expectedInboxCount: number,
                              ) => Effect.Effect<AcpSteerNowBeforeCancelResult>,
                            ): Effect.Effect<AcpSteerNowCancelOutcome> =>
                              Effect.uninterruptible(
                                Effect.gen(function* () {
                                  const gate = yield* Deferred.make<void, never>();
                                  const armed = yield* runRuntimeCallbackAtGeneration(
                                    generation,
                                    Effect.gen(function* () {
                                      const current = yield* Ref.get(activeTurn);
                                      if (
                                        current === null ||
                                        current.finalized ||
                                        current.interrupted ||
                                        current.providerTurnId !== turnInput.providerTurnId
                                      ) {
                                        return {
                                          ok: false as const,
                                          outcome: "unavailable" as const,
                                        };
                                      }
                                      yield* syncSteerDelivery(current);
                                      if (current.pendingSteerDispatchAttempts.size > 0) {
                                        return {
                                          ok: false as const,
                                          outcome: "unavailable" as const,
                                        };
                                      }
                                      const inFlightUnconfirmed: Array<PendingPromptSteer> = [];
                                      for (const steer of current.pendingPromptSteers) {
                                        if (steer.released || steer.deliveryConfirmed) continue;
                                        if (
                                          steer.expectedUserInputOrdinal > 0 &&
                                          steer.attemptDispatched !== null &&
                                          (yield* Deferred.isDone(steer.attemptDispatched))
                                        ) {
                                          inFlightUnconfirmed.push(steer);
                                        }
                                      }
                                      if (inFlightUnconfirmed.length === 0) {
                                        const hasAnyUnconfirmed = current.pendingPromptSteers.some(
                                          (steer) => !steer.released && !steer.deliveryConfirmed,
                                        );
                                        return {
                                          ok: false as const,
                                          outcome: hasAnyUnconfirmed
                                            ? ("unavailable" as const)
                                            : ("already_delivered" as const),
                                        };
                                      }
                                      const groupsByOrdinal = new Map<
                                        number,
                                        Array<PendingPromptSteer>
                                      >();
                                      for (const steer of inFlightUnconfirmed) {
                                        const group = groupsByOrdinal.get(
                                          steer.expectedUserInputOrdinal,
                                        );
                                        if (group === undefined) {
                                          groupsByOrdinal.set(steer.expectedUserInputOrdinal, [
                                            steer,
                                          ]);
                                        } else {
                                          group.push(steer);
                                        }
                                      }
                                      const frozenGroups: ReadonlyArray<
                                        ReadonlyArray<PendingPromptSteer>
                                      > = [...groupsByOrdinal.entries()]
                                        .sort(([left], [right]) => left - right)
                                        .map(([, steers]) => steers);
                                      // Pause followPrompt settlement and steer delivery sync while
                                      // deleting inbox steers so an end_turn or poll cannot drop them.
                                      current.steerNowSettlementGate = gate;
                                      return { ok: true as const, current, frozenGroups };
                                    }),
                                  );
                                  const armedValue = Option.getOrUndefined(armed);
                                  if (armedValue === undefined) return "unavailable";
                                  if (!armedValue.ok) return armedValue.outcome;
                                  const { current, frozenGroups } = armedValue;

                                  const releaseGate = Effect.sync(() => {
                                    if (current.steerNowSettlementGate === gate) {
                                      current.steerNowSettlementGate = null;
                                    }
                                  }).pipe(
                                    Effect.andThen(Deferred.succeed(gate, undefined)),
                                    Effect.asVoid,
                                  );

                                  return yield* Effect.gen(function* () {
                                    const beforeResult = yield* beforeCancel(
                                      frozenGroups.length,
                                    ).pipe(
                                      Effect.orElseSucceed((): AcpSteerNowBeforeCancelResult => ({
                                        status: "unavailable",
                                      })),
                                    );
                                    if (
                                      beforeResult.uncertainDeletes !== undefined &&
                                      beforeResult.uncertainDeletes.length > 0
                                    ) {
                                      const uncertainDeletes = beforeResult.uncertainDeletes;
                                      yield* runRuntimeCallbackAtGeneration(
                                        generation,
                                        Effect.sync(() => {
                                          for (const entry of uncertainDeletes) {
                                            for (const steer of frozenGroups[entry.index] ?? []) {
                                              steer.deleteAttemptedUncertain = true;
                                              steer.uncertainDeleteNativeMessageId =
                                                entry.nativeMessageId ?? null;
                                            }
                                          }
                                        }),
                                      );
                                    }
                                    if (beforeResult.status !== "proceed") {
                                      return beforeResult.status;
                                    }

                                    const selected = yield* runRuntimeCallbackAtGeneration(
                                      generation,
                                      Effect.sync(() => {
                                        if (current.finalized || current.interrupted) {
                                          return undefined;
                                        }
                                        const toResend = selectDeletedSteers(
                                          frozenGroups,
                                          beforeResult.deletedSelection,
                                        ).filter(
                                          (steer) =>
                                            !steer.released &&
                                            !steer.deliveryConfirmed &&
                                            current.pendingPromptSteers.includes(steer),
                                        );
                                        if (toResend.length === 0) {
                                          return { toResend, wireAlreadySettled: false };
                                        }
                                        for (const steer of toResend) {
                                          steer.attemptDispatched = null;
                                          steer.resendGeneration += 1;
                                        }
                                        const wireAlreadySettled = !hasActiveNativePromptUpTo(
                                          current,
                                          current.promptSequence,
                                        );
                                        return { toResend, wireAlreadySettled };
                                      }),
                                    );
                                    const selectedValue = Option.getOrUndefined(selected);
                                    if (selectedValue === undefined) return "unavailable";
                                    const { toResend } = selectedValue;
                                    if (toResend.length === 0) return "already_delivered";

                                    const collectWithRetryingSteers = (
                                      base: ReadonlyArray<PendingPromptSteer>,
                                    ): ReadonlyArray<PendingPromptSteer> => {
                                      const combined: Array<PendingPromptSteer> = [...base];
                                      const seen = new Set(combined);
                                      for (const steer of current.pendingPromptSteers) {
                                        if (
                                          seen.has(steer) ||
                                          steer.released ||
                                          steer.deliveryConfirmed ||
                                          steer.attemptDispatched !== null ||
                                          steer.expectedUserInputOrdinal !== 0
                                        ) {
                                          continue;
                                        }
                                        steer.resendGeneration += 1;
                                        combined.push(steer);
                                        seen.add(steer);
                                      }
                                      return combined;
                                    };

                                    const requeueWithoutCancel = Effect.gen(function* () {
                                      const wireNow = !hasActiveNativePromptUpTo(
                                        current,
                                        current.promptSequence,
                                      );
                                      let steersToResend: ReadonlyArray<PendingPromptSteer> =
                                        toResend;
                                      if (wireNow) {
                                        const updated = yield* runRuntimeCallbackAtGeneration(
                                          generation,
                                          Effect.sync(() => {
                                            current.steerNowCancelledUpToSequence = Math.max(
                                              current.steerNowCancelledUpToSequence,
                                              current.promptSequence,
                                            );
                                            return collectWithRetryingSteers(toResend);
                                          }),
                                        );
                                        if (Option.isSome(updated)) {
                                          steersToResend = updated.value;
                                        }
                                      }
                                      yield* launchCombinedResend(current, steersToResend, {
                                        asMidTurnSteer: !wireNow,
                                        bypassSteerNowGate: gate,
                                      });
                                    });

                                    // Partial delete: a newer steer was already dequeued by the agent,
                                    // so skip cancel and re-queue the deleted older steers cleanly.
                                    if (beforeResult.skipCancel === true) {
                                      yield* requeueWithoutCancel;
                                      return "deferred_background";
                                    }

                                    if (
                                      !selectedValue.wireAlreadySettled &&
                                      beforeResult.confirmBeforeCancel !== undefined
                                    ) {
                                      const stillSafeToCancel = yield* beforeResult
                                        .confirmBeforeCancel()
                                        .pipe(Effect.orElseSucceed(() => false));
                                      if (!stillSafeToCancel) {
                                        yield* requeueWithoutCancel;
                                        return "deferred_background";
                                      }
                                    }

                                    const prepared = yield* runRuntimeCallbackAtGeneration(
                                      generation,
                                      Effect.gen(function* () {
                                        if (current.finalized || current.interrupted) {
                                          return { _tag: "Unavailable" as const };
                                        }
                                        const cancelUpTo = current.promptSequence;
                                        const settledNow = !hasActiveNativePromptUpTo(
                                          current,
                                          cancelUpTo,
                                        );
                                        if (!settledNow) {
                                          if (!(yield* Deferred.isDone(current.promptDispatched))) {
                                            return { _tag: "Defer" as const };
                                          }
                                          const latestBg = yield* readBackgroundSnapshot(current);
                                          if (
                                            latestBg.hasBackgroundWork ||
                                            latestBg.hasPendingUserRequest === true
                                          ) {
                                            return { _tag: "Defer" as const };
                                          }
                                        }
                                        // Include rejected -32603 steers waiting to retry whose retry loop
                                        // is about to be cancelled by `steerNowCancelledUpToSequence`.
                                        const steersToResend = collectWithRetryingSteers(toResend);
                                        current.steerNowCancelling = true;
                                        current.steerNowCancelledUpToSequence = Math.max(
                                          current.steerNowCancelledUpToSequence,
                                          cancelUpTo,
                                        );
                                        const allCancelledSettled = settledNow
                                          ? undefined
                                          : yield* Deferred.make<void, never>();
                                        if (allCancelledSettled !== undefined) {
                                          current.steerNowCancelDrain = {
                                            upToSequence: cancelUpTo,
                                            settled: allCancelledSettled,
                                          };
                                        }
                                        current.completedPreSteerStep = null;
                                        current.preSteerToolBoundaryPassed = false;
                                        if (!settledNow) {
                                          yield* closeTextStreams(current, "interrupted");
                                        }
                                        return {
                                          _tag: "Proceed" as const,
                                          allCancelledSettled,
                                          settledNow,
                                          steersToResend,
                                        };
                                      }),
                                    );
                                    const preparedValue = Option.getOrUndefined(prepared);
                                    if (
                                      preparedValue === undefined ||
                                      preparedValue._tag === "Unavailable"
                                    ) {
                                      return "unavailable";
                                    }
                                    if (preparedValue._tag === "Defer") {
                                      yield* requeueWithoutCancel;
                                      return "deferred_background";
                                    }

                                    if (
                                      !preparedValue.settledNow &&
                                      preparedValue.allCancelledSettled !== undefined
                                    ) {
                                      yield* runtime.cancel.pipe(
                                        Effect.timeoutOption("5 seconds"),
                                        Effect.ignore,
                                      );
                                      // Wait for every cancelled native prompt's wire response so the agent
                                      // sees the re-sent steer as a fresh prompt instead of racing cancel.
                                      yield* Effect.raceFirst(
                                        Deferred.await(preparedValue.allCancelledSettled),
                                        Deferred.await(current.completed),
                                      ).pipe(Effect.timeoutOption("5 seconds"), Effect.ignore);
                                    }

                                    const wireSettled =
                                      preparedValue.settledNow ||
                                      (preparedValue.allCancelledSettled !== undefined &&
                                        (yield* Deferred.isDone(
                                          preparedValue.allCancelledSettled,
                                        )));
                                    if (current.finalized || current.interrupted) {
                                      if (current.interrupted && !current.finalized) {
                                        yield* runRuntimeCallbackAtGeneration(
                                          generation,
                                          Effect.gen(function* () {
                                            if (
                                              current.interrupted &&
                                              !current.finalized &&
                                              (wireSettled ||
                                                !hasActiveNativePromptUpTo(
                                                  current,
                                                  current.promptSequence,
                                                ))
                                            ) {
                                              yield* finalizeTurn(current, "interrupted");
                                            }
                                          }),
                                        );
                                      }
                                      return "unavailable";
                                    }
                                    if (!wireSettled) {
                                      // Cancel was not confirmed on the wire: re-queue deleted steers
                                      // as a mid-turn steer instead of racing a fresh plain prompt.
                                      yield* launchCombinedResend(
                                        current,
                                        preparedValue.steersToResend,
                                        {
                                          asMidTurnSteer: true,
                                          bypassSteerNowGate: gate,
                                        },
                                      );
                                      return "unavailable";
                                    }

                                    yield* launchCombinedResend(
                                      current,
                                      preparedValue.steersToResend,
                                      {
                                        asMidTurnSteer: false,
                                        bypassSteerNowGate: gate,
                                      },
                                    );
                                    return "interrupted" as const;
                                  }).pipe(
                                    Effect.ensuring(
                                      Effect.sync(() => {
                                        current.steerNowCancelling = false;
                                        current.steerNowCancelDrain = null;
                                      }).pipe(Effect.andThen(releaseGate)),
                                    ),
                                  );
                                }),
                              );

                            yield* flavor.onSteerNow!({
                              threadId: context.input.threadId,
                              sessionId: context.nativeThreadId,
                              runtime,
                              turnStartStepIndex: context.steerDeliveryWatcher?.turnStartStepIndex,
                              getBackgroundState,
                              cancelPromptAndResendPendingSteers,
                            });
                          }),
                    (context) =>
                      context === undefined
                        ? Effect.void
                        : Effect.sync(() => {
                            context.steerNowInFlight = false;
                          }),
                  );
                }),
              }),
          steerTurn: Effect.fn("AcpAdapter.steerTurn")(
            function* (turnInput) {
              if (steersWithPrompt) return yield* steerWithPrompt(turnInput);
              const steering = flavor.steering;
              // A text-only steer leaves attachments to the orchestrator's restart.
              if (
                steering === undefined ||
                (turnInput.message.attachments.length > 0 &&
                  flavor.capabilities.turns.activeSteeringAcceptsAttachments === false)
              ) {
                return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                  driver,
                  providerThreadId: turnInput.providerThread.id,
                });
              }
              const context = yield* Ref.get(activeTurn);
              if (
                context === null ||
                context.finalized ||
                context.providerTurnId !== turnInput.providerTurnId
              ) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
                });
              }
              if (steering.declines?.(turnInput.message.text) === true) {
                return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                });
              }
              if (turnInput.modelSelection !== undefined) {
                yield* runtimeTransitionPermit.withPermit(
                  applyLiveModelSelection({
                    modelSelection: turnInput.modelSelection,
                    runtimePolicy: context.input.runtimePolicy,
                  }),
                );
              }
              // An agent that drops an early cancel drops an early steer too.
              const startHold = flavor.cancelAfterPromptStarts;
              if (startHold !== undefined) {
                yield* Deferred.await(context.promptStarted).pipe(
                  Effect.timeoutOption(startHold.bound),
                );
              }
              const text = yield* providerMessageTextWithAttachmentPaths({
                text: turnInput.message.text,
                attachments: turnInput.message.attachments,
                resolveAttachmentPath: host.resolveAttachmentPath,
                resolveExtractedTextPath: host.resolveExtractedTextPath,
              });
              const { blocks: images, corruptedNotes } = yield* imageAttachmentBlocks(
                turnInput.message.attachments,
              );
              const isNativeSlashCommand = ProviderAdapter.opensWithSlashCommand(
                turnInput.message.text,
              );
              const activeSteerMcpSession =
                flavor.dynamicAppContext === undefined
                  ? undefined
                  : yield* mcpSessions.read(turnInput.threadId);
              const effectiveActiveSteerAppContext =
                flavor.dynamicAppContext === undefined
                  ? turnInput.appContext
                  : flavor.dynamicAppContext({
                      appContext: turnInput.appContext,
                      capabilities: activeSteerMcpSession?.capabilities,
                    });
              const compactionMarker = (yield* Ref.get(compactionMarkers)).get(
                context.nativeThreadId,
              );
              const committedAppContext = (yield* Ref.get(deliveredAppContext)).get(
                context.nativeThreadId,
              );
              const seenAppContext = context.appContextOffered ?? committedAppContext;
              const appContextEntries = unsentAcpAppContext(
                effectiveActiveSteerAppContext,
                seenAppContext,
                isNativeSlashCommand,
              );
              const fencedContext = renderAcpAppContext(
                appContextEntries,
                seenAppContext,
                committedAppContext,
                flavor.trustedAppContextKeys,
              ).join("\n");
              const baseSteerText =
                appContextEntries.length === 0
                  ? text
                  : text.length > 0
                    ? `${fencedContext}\n\n${text}`
                    : fencedContext;
              const steerText =
                corruptedNotes.length === 0
                  ? baseSteerText
                  : baseSteerText.length > 0
                    ? `${baseSteerText}\n\n${corruptedNotes.join("\n")}`
                    : corruptedNotes.join("\n");
              const appContextSequence =
                appContextEntries.length === 0 ? 0 : ++context.appContextSequence;
              const steerId = yield* steering.send(
                runtime,
                context.nativeThreadId,
                steerText,
                images,
              );
              let steerConfirmed = true;
              if (steerId !== undefined) {
                const injected = steerInjection(steerId);
                // The agent reads a steer at its next step. One that lands after the last
                // step is dropped, and the turn settles right after; the orchestrator then
                // sends it as a follow-up. The bound keeps Stop from queueing behind a tool.
                const outcome = yield* Effect.raceFirst(
                  Deferred.await(injected).pipe(Effect.as("injected" as const)),
                  Deferred.await(context.promptWireSettled).pipe(Effect.as("settled" as const)),
                ).pipe(Effect.timeoutOption(STEER_DELIVERY_BOUND));
                steerInjections.delete(steerId);
                if (Option.contains(outcome, "settled") && !(yield* Deferred.isDone(injected))) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: `Provider turn ${turnInput.providerTurnId} ended before it read the steering message.`,
                  });
                }
                // A steer still unread at the bound may yet be dropped, so its notes stay unsent.
                steerConfirmed = yield* Deferred.isDone(injected);
              }
              if (
                steerConfirmed &&
                appContextEntries.length > 0 &&
                !context.interrupted &&
                (yield* Ref.get(compactionMarkers)).get(context.nativeThreadId) === compactionMarker
              ) {
                context.appContextOffered = mergeAcpAppContext(
                  context.appContextOffered ??
                    (yield* Ref.get(deliveredAppContext)).get(context.nativeThreadId),
                  appContextEntries,
                );
                yield* commitAcpAppContext({
                  context,
                  entries: appContextEntries,
                  compactionMarker,
                  sequence: appContextSequence,
                  delivered: turnInput.appContextDelivered,
                });
              }
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterSteerRunUnsupportedError" ||
                  // Onicode's steering.declines (Grok `$skill`) and waiting user prompts send the message as the next turn.
                  cause._tag === "ProviderAdapterSteerDeclinedError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          ...(flavor.appliesModelSelectionLive === true
            ? {
                applyModelSelection: Effect.fn("AcpAdapter.applyModelSelection")(function* ({
                  providerThread,
                  modelSelection,
                }) {
                  yield* runtimeTransitionPermit.withPermit(
                    Effect.gen(function* () {
                      const nativeId = providerThread.nativeThreadRef?.nativeId;
                      if (nativeId == null || (yield* Ref.get(activeSessionId)) !== nativeId) {
                        return;
                      }
                      const context = yield* Ref.get(activeTurn);
                      yield* applyLiveModelSelection({
                        modelSelection,
                        runtimePolicy: context?.input.runtimePolicy ?? latestRuntimePolicy,
                      });
                    }),
                  );
                }),
              }
            : {}),
          // The held turn already waits on these commands; their tool calls carry no task id,
          // so any id matches while one runs on this thread.
          ...(flavor.toolOutlivesPrompt === undefined
            ? {}
            : {
                holdsTurnForBackgroundWait: true as const,
                awaitBackgroundTasks: Effect.fn("AcpAdapter.awaitBackgroundTasks")(function* ({
                  providerThread,
                  taskIds,
                  awaited,
                }) {
                  const outlives = flavor.toolOutlivesPrompt;
                  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
                  const dedupedTaskIds = [...new Set(taskIds)];
                  if (
                    outlives === undefined ||
                    !defersFinalizeForBackgroundWork ||
                    nativeThreadId == null ||
                    dedupedTaskIds.length === 0
                  ) {
                    return { matched: [] };
                  }
                  return yield* runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      const context = yield* Ref.get(activeTurn);
                      const liveContext =
                        context !== null &&
                        !context.finalized &&
                        context.nativeThreadId === nativeThreadId
                          ? context
                          : null;
                      const runningOutliving =
                        liveContext === null
                          ? []
                          : [...liveContext.tools.values()].filter(
                              (tool) => toolStatus(tool.status) === "running" && outlives(tool),
                            );
                      const detached = yield* Ref.get(detachedUnawaitedTools);
                      const expiredIds = yield* Ref.get(expiredDetachedToolIds);
                      const knownDetachedIds = new Set<string>(expiredIds);
                      const runningDetached: Array<string> = [];
                      for (const [toolCallId, owner] of detached) {
                        if (owner.nativeThreadId !== nativeThreadId) continue;
                        knownDetachedIds.add(toolCallId);
                        const tool = owner.tools.get(toolCallId);
                        if (
                          tool !== undefined &&
                          toolStatus(tool.status) === "running" &&
                          outlives(tool) &&
                          flavor.isPersistentBackgroundTool?.(tool) !== true
                        ) {
                          runningDetached.push(toolCallId);
                        }
                      }
                      const awaitedMap = yield* Ref.get(detachedAwaitedToolIds);
                      const runningDetachedSet = new Set(runningDetached);
                      const runningDetachedAwaited = runningDetached.filter((toolCallId) =>
                        awaitedMap.has(toolCallId),
                      );
                      const runningDetachedAwaitedSet = new Set(runningDetachedAwaited);
                      // Partition exact detached toolCallIds from opaque agent task IDs so an
                      // already-released or expired exact ID never triggers the opaque fallback,
                      // and mixed batches can resolve both exact detached and opaque live IDs.
                      const exactKnownIds: Array<string> = [];
                      const opaqueIds: Array<string> = [];
                      for (const taskId of dedupedTaskIds) {
                        if (knownDetachedIds.has(taskId)) exactKnownIds.push(taskId);
                        else opaqueIds.push(taskId);
                      }
                      if (awaited) {
                        const exactTargetDetached = exactKnownIds.filter((toolCallId) =>
                          runningDetachedSet.has(toolCallId),
                        );
                        const opaqueMatchesLive =
                          opaqueIds.length > 0 &&
                          liveContext !== null &&
                          runningOutliving.length > 0;
                        const opaqueMatchesDetached =
                          opaqueIds.length > 0 &&
                          liveContext === null &&
                          runningDetachedAwaited.length > 0;
                        const targetDetached = [
                          ...new Set([
                            ...exactTargetDetached,
                            ...(opaqueMatchesDetached ? runningDetachedAwaited : []),
                          ]),
                        ];
                        if (!opaqueMatchesLive && targetDetached.length === 0) {
                          return { matched: [] };
                        }
                        if (liveContext !== null && opaqueMatchesLive) {
                          for (const tool of runningOutliving) {
                            liveContext.unawaitedToolCallIds.delete(tool.toolCallId);
                          }
                        }
                        if (targetDetached.length > 0) {
                          const now = yield* Clock.currentTimeMillis;
                          let changed = false;
                          yield* Ref.update(detachedAwaitedToolIds, (current) => {
                            let next: Map<string, number> | null = null;
                            for (const toolCallId of targetDetached) {
                              // Preserve existing quiet-window timestamps; only provider progress refreshes them.
                              if (current.has(toolCallId)) continue;
                              if (next === null) next = new Map(current);
                              next.set(toolCallId, now);
                              changed = true;
                            }
                            return next ?? current;
                          });
                          if (changed) {
                            yield* ensureDetachedAwaitedHoldExpiry();
                            yield* publishPendingDetachedTasks(
                              nativeThreadId,
                              context?.nativeThreadId === nativeThreadId ? context : null,
                            );
                          }
                        }
                        return {
                          matched: [
                            ...exactTargetDetached,
                            ...(opaqueMatchesLive || opaqueMatchesDetached ? opaqueIds : []),
                          ],
                        };
                      }
                      const heldLive =
                        liveContext === null
                          ? []
                          : runningOutliving.filter(
                              (tool) => !liveContext.unawaitedToolCallIds.has(tool.toolCallId),
                            );
                      const exactTargetDetached = exactKnownIds.filter((toolCallId) =>
                        runningDetachedAwaitedSet.has(toolCallId),
                      );
                      // Keep opaque releases on the live-turn path while a turn is active so
                      // repeated live releases never fall through to an earlier turn's wait.
                      const opaqueMatchesLive =
                        opaqueIds.length > 0 && liveContext !== null && heldLive.length > 0;
                      const opaqueMatchesDetached =
                        opaqueIds.length > 0 &&
                        liveContext === null &&
                        runningDetachedAwaited.length > 0;
                      const targetDetached = [
                        ...new Set([
                          ...exactTargetDetached,
                          ...(opaqueMatchesDetached ? runningDetachedAwaited : []),
                        ]),
                      ];
                      if (!opaqueMatchesLive && targetDetached.length === 0) {
                        return { matched: [] };
                      }
                      if (liveContext !== null && opaqueMatchesLive) {
                        for (const tool of heldLive) {
                          liveContext.unawaitedToolCallIds.add(tool.toolCallId);
                        }
                        yield* rearmDeferredFinalize(liveContext);
                        yield* scheduleUnsettledReplyVerification(liveContext);
                      }
                      if (targetDetached.length > 0) {
                        yield* Ref.update(detachedAwaitedToolIds, (current) => {
                          let next: Map<string, number> | null = null;
                          for (const toolCallId of targetDetached) {
                            if (!current.has(toolCallId)) continue;
                            if (next === null) next = new Map(current);
                            next.delete(toolCallId);
                          }
                          return next ?? current;
                        });
                        yield* publishPendingDetachedTasks(
                          nativeThreadId,
                          context?.nativeThreadId === nativeThreadId ? context : null,
                        );
                      }
                      return {
                        matched: [
                          ...exactTargetDetached,
                          ...(opaqueMatchesLive || opaqueMatchesDetached ? opaqueIds : []),
                        ],
                      };
                    }),
                  );
                }),
              }),
          interruptTurn: Effect.fn("AcpAdapter.interruptTurn")(
            function* (turnInput: ProviderAdapter.ProviderAdapterInterruptInput) {
              return yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  yield* restore(runtimeTransitionPermit.take(1));
                  // Stop's caller times out on this call. The transition runs in its own fiber so
                  // a stalled hard teardown keeps its state and permit without holding the caller.
                  const transitionFiber = yield* Effect.gen(function* () {
                    const transition = yield* Effect.gen(function* () {
                      const interruptContext = yield* Ref.get(activeTurn);
                      if (
                        followsAgentWorkState &&
                        turnInput.requestRuntimeRestart === true &&
                        (interruptContext === null ||
                          interruptContext.providerTurnId === turnInput.providerTurnId)
                      ) {
                        // ACP cancel leaves native children alive; close confirms session-wide Stop.
                        pendingStopCloseTurn = interruptContext;
                        // Interruptible, or neither this timeout nor the caller's could end a hung close.
                        const closed = yield* restore(
                          runtime
                            .closeSession()
                            .pipe(Effect.timeoutOption(ACP_STOP_CONFIRM_TIMEOUT_MS)),
                        ).pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProviderAdapter.ProviderAdapterProtocolError({
                                driver,
                                detail:
                                  "The agent refused to close its session; background work may still run",
                                cause,
                              }),
                          ),
                        );
                        if (Option.isNone(closed)) {
                          return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                            driver,
                            providerThreadId: turnInput.providerThread.id,
                            providerTurnId: turnInput.providerTurnId,
                            timeoutMs: ACP_STOP_CONFIRM_TIMEOUT_MS,
                          });
                        }
                        yield* runtimeCallbackPermit.withPermit(
                          Effect.gen(function* () {
                            // Callbacks can settle the turn while close is awaiting confirmation.
                            const context = yield* Ref.get(activeTurn);
                            const carryover = yield* Ref.get(carryoverSubagents);
                            yield* Ref.set(stoppedRunQuarantine, true);
                            yield* requireRuntimeRestart;
                            agentWork = null;
                            agentRequests.clear();
                            nativeChildren.clear();
                            yield* quarantineStoppedRun();
                            if (context !== null) context.interrupted = true;
                            yield* cancelPendingRuntimeRequests();
                            yield* terminalizeCarryoverSubagents(carryover);
                            if (context !== null) {
                              yield* finalizeTurn(context, "interrupted");
                            }
                          }),
                        );
                        return undefined;
                      }
                      const softSteerCandidate =
                        flavor.preserveRuntimeOnSettledInterrupt === true &&
                        turnInput.requestRuntimeRestart !== true &&
                        interruptContext?.providerTurnId === turnInput.providerTurnId;
                      // Native return can precede its callback; drain responses under the permit and check wire settlement before cancel.
                      let settledSoftInterrupt = false;
                      if (softSteerCandidate && interruptContext !== null) {
                        const promptSettledUnderPermit = yield* runtimeCallbackPermit.withPermit(
                          awaitAdmittedNativeResponses.pipe(
                            Effect.andThen(
                              Effect.sync(() => interruptContext.promptSettled === true),
                            ),
                          ),
                        );
                        const wireSettled = yield* Deferred.isDone(
                          interruptContext.promptWireSettled,
                        );
                        settledSoftInterrupt =
                          (promptSettledUnderPermit || wireSettled) &&
                          !(
                            interruptContext.outcomeResumeFiber !== undefined &&
                            interruptContext.activeNativePromptSequences.size > 0
                          );
                      }
                      const restartRuntime =
                        !settledSoftInterrupt &&
                        (turnInput.requestRuntimeRestart === true ||
                          flavor.restartRuntimeOnEveryInterrupt === true);
                      const hardRestart =
                        restartRuntime && flavor.terminateRuntimeProcessGroupOnInterrupt === true;
                      if (hardRestart) {
                        const teardownState = yield* Ref.get(runtimeTeardownState);
                        if (teardownState._tag === "Failed") {
                          return yield* teardownState.error;
                        }
                        if (teardownState._tag === "InProgress") {
                          yield* Effect.logInfo(
                            "ACP interrupt awaiting in-progress hard teardown",
                            {
                              driver,
                              providerTurnId: turnInput.providerTurnId,
                            },
                          );
                          yield* Deferred.await(teardownState.completed);
                          return undefined;
                        }
                      }
                      const context = interruptContext;
                      if (context?.providerTurnId !== turnInput.providerTurnId) {
                        // Contain orphan runtimes on Stop; session-wide teardown must not touch another active turn.
                        const containOrphanRuntime =
                          context === null &&
                          hardRestart &&
                          turnInput.requestRuntimeRestart === true;
                        const clearSettledBackgroundWork =
                          context === null &&
                          !hardRestart &&
                          turnInput.requestRuntimeRestart === true &&
                          ((yield* pendingBackgroundWork) || (yield* releasedToolRunning));
                        yield* Effect.logWarning(
                          containOrphanRuntime
                            ? "ACP Stop raced a soft interrupt that cleared the turn; containing the orphan runtime"
                            : clearSettledBackgroundWork
                              ? "ACP Stop arrived with settled-turn background work; clearing pending work and restarting runtime"
                              : "ACP interrupt raced transport teardown or a prior Stop; treating as already interrupted",
                          {
                            driver,
                            requestedProviderTurnId: turnInput.providerTurnId,
                            activeProviderTurnId: context?.providerTurnId ?? null,
                            hardRestart,
                            requestRuntimeRestart: turnInput.requestRuntimeRestart === true,
                            teardownState: (yield* Ref.get(runtimeTeardownState))._tag,
                          },
                        );
                        if (containOrphanRuntime) {
                          const teardownBarrier = yield* Deferred.make<
                            void,
                            ProviderAdapter.ProviderAdapterProtocolError
                          >();
                          yield* runtimeCallbackPermit.withPermit(
                            Effect.gen(function* () {
                              yield* awaitAdmittedNativeResponses;
                              const stoppedGeneration = yield* Ref.get(runtimeCallbackGeneration);
                              yield* quarantineNativeTransportAtGeneration(stoppedGeneration);
                              yield* Ref.set(runtimeTeardownState, {
                                _tag: "InProgress",
                                completed: teardownBarrier,
                              });
                              yield* advanceRuntimeCallbackGeneration;
                            }),
                          );
                          const orphanCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
                          yield* quarantineStoppedRun();
                          yield* cancelPendingRuntimeRequests();
                          yield* terminalizeCarryoverSubagents(orphanCarryover);
                          if (runtime.terminateProcessGroup === undefined) {
                            const error = new ProviderAdapter.ProviderAdapterProtocolError({
                              driver,
                              detail:
                                "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                            });
                            yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                            yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                            return yield* error;
                          }
                          const teardownExit = yield* runtime.terminateProcessGroup.pipe(
                            Effect.exit,
                          );
                          if (Exit.isFailure(teardownExit)) {
                            const error = new ProviderAdapter.ProviderAdapterProtocolError({
                              driver,
                              detail:
                                "ACP orphan runtime process-group teardown failed; the session is poisoned",
                              payload: Cause.squash(teardownExit.cause),
                            });
                            yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                            yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                            return yield* error;
                          }
                          yield* requireRuntimeRestart;
                          yield* Ref.set(runtimeTeardownState, { _tag: "Idle" });
                          yield* Deferred.succeed(teardownBarrier, undefined).pipe(Effect.ignore);
                        } else if (clearSettledBackgroundWork) {
                          // Work that outlived its turn runs in the agent process, so Stop retires it.
                          yield* runtimeCallbackPermit.withPermit(
                            Effect.gen(function* () {
                              yield* awaitAdmittedNativeResponses;
                              yield* quarantineNativeTransportAtGeneration(
                                yield* Ref.get(runtimeCallbackGeneration),
                              );
                              yield* advanceRuntimeCallbackGeneration;
                            }),
                          );
                          yield* requireRuntimeRestart;
                          if (runtimeScope !== undefined) {
                            yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
                          }
                          // Client terminals belong to the session, so the runtime scope leaves them running.
                          if (clientTerminals !== undefined) yield* clientTerminals.disposeAll;
                          yield* endReleasedTools("interrupted");
                          const orphanCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
                          yield* quarantineStoppedRun();
                          yield* cancelPendingRuntimeRequests();
                          yield* terminalizeCarryoverSubagents(orphanCarryover, "interrupted");
                        }
                        return undefined;
                      }
                      const teardownBarrier = hardRestart
                        ? yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>()
                        : null;
                      if (teardownBarrier !== null) {
                        yield* runtimeCallbackPermit.withPermit(
                          Effect.gen(function* () {
                            yield* awaitAdmittedNativeResponses;
                            const stoppedGeneration = yield* Ref.get(runtimeCallbackGeneration);
                            yield* quarantineNativeTransportAtGeneration(stoppedGeneration);
                            yield* Ref.set(runtimeTeardownState, {
                              _tag: "InProgress",
                              completed: teardownBarrier,
                            });
                            yield* advanceRuntimeCallbackGeneration;
                          }),
                        );
                      }
                      return {
                        context,
                        restartRuntime,
                        hardRestart,
                        teardownBarrier,
                        settledSoftInterrupt,
                      };
                    }).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          pendingStopCloseTurn = null;
                        }),
                      ),
                    );
                    if (transition === undefined) return;
                    const {
                      context,
                      restartRuntime,
                      hardRestart,
                      teardownBarrier,
                      settledSoftInterrupt,
                    } = transition;
                    const poisonTeardown = Effect.fnUntraced(function* (
                      detail: string,
                      payload?: unknown,
                    ) {
                      const error = new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail,
                        ...(payload === undefined ? {} : { payload }),
                      });
                      yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                      yield* Deferred.fail(teardownBarrier!, error).pipe(Effect.ignore);
                      return error;
                    });
                    const runTransition = Effect.gen(function* () {
                      const waitingOnOutcomeResume = context.outcomeResumeFiber !== undefined;
                      const hasOpenNativePrompt = context.activeNativePromptSequences.size > 0;
                      context.interrupted = true;
                      yield* cancelOutcomeResume(context);
                      for (const gate of context.pendingSteerRetryGates.values()) {
                        yield* Deferred.succeed(gate, undefined);
                      }
                      context.pendingSteerRetryGates.clear();
                      if (hardRestart || turnInput.requestRuntimeRestart === true) {
                        yield* quarantineStoppedRun();
                      }
                      // A settled soft interrupt keeps background subagents, and with them their MCP calls.
                      yield* cancelPendingRuntimeRequests({ stopMcpCalls: !settledSoftInterrupt });
                      // Finalize before killing so projection catches up and concurrent interrupts see activeTurn cleared.
                      if (
                        (hardRestart ||
                          context.promptSettled ||
                          settledSoftInterrupt ||
                          waitingOnOutcomeResume) &&
                        !context.finalized
                      ) {
                        yield* finalizeTurn(context, "interrupted");
                      }
                      if (hardRestart) {
                        if (runtime.terminateProcessGroup === undefined) {
                          return yield* poisonTeardown(
                            "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                          ).pipe(Effect.flatMap(Effect.fail));
                        }
                        const teardownExit = yield* runtime.terminateProcessGroup!.pipe(
                          Effect.exit,
                        );
                        if (Exit.isFailure(teardownExit)) {
                          return yield* poisonTeardown(
                            "ACP runtime process-group teardown failed; the session is poisoned",
                            Cause.squash(teardownExit.cause),
                          ).pipe(Effect.flatMap(Effect.fail));
                        }
                        yield* requireRuntimeRestart;
                        yield* Ref.set(runtimeTeardownState, { _tag: "Idle" });
                        yield* Deferred.succeed(teardownBarrier!, undefined).pipe(Effect.ignore);
                      } else {
                        // Settled soft interrupts and outcome-backoff waits with no open prompt have nothing to cancel.
                        if (!settledSoftInterrupt) {
                          if (waitingOnOutcomeResume) {
                            if (hasOpenNativePrompt) {
                              yield* runtime.cancel;
                            }
                          } else if (yield* promptStillRunsAfterHold(context)) {
                            yield* runtime.cancel;
                          }
                        }
                        if (restartRuntime && flavor.restartRuntimeAfterInterrupt === true) {
                          yield* requireRuntimeRestart;
                        }
                      }
                      const stopped = yield* Deferred.await(context.completed).pipe(
                        Effect.timeoutOption(ACP_STOP_CONFIRM_TIMEOUT_MS),
                      );
                      // The turn stays open: the agent may still be working, and the user
                      // decides whether to Force stop it.
                      if (Option.isNone(stopped)) {
                        return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver,
                          providerThreadId: turnInput.providerThread.id,
                          providerTurnId: turnInput.providerTurnId,
                          timeoutMs: ACP_STOP_CONFIRM_TIMEOUT_MS,
                        });
                      }
                    });
                    if (!hardRestart) {
                      return yield* restore(runTransition);
                    }
                    return yield* runTransition.pipe(
                      Effect.catchCause((cause) =>
                        Effect.gen(function* () {
                          const state = yield* Ref.get(runtimeTeardownState);
                          if (state._tag === "InProgress") {
                            yield* poisonTeardown(
                              "ACP hard teardown failed unexpectedly; the session is poisoned",
                              Cause.squash(cause),
                            );
                          }
                          return yield* Effect.failCause(cause);
                        }),
                      ),
                    );
                  }).pipe(
                    Effect.ensuring(runtimeTransitionPermit.release(1)),
                    Effect.forkIn(sessionScope, { startImmediately: true, uninterruptible: true }),
                  );
                  return yield* restore(Fiber.join(transitionFiber)).pipe(
                    Effect.onInterrupt(() =>
                      Fiber.interrupt(transitionFiber).pipe(Effect.forkDetach, Effect.asVoid),
                    ),
                  );
                }),
              );
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterInterruptTimeoutError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterInterruptError({
                        driver,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          respondToRuntimeRequest: (requestInput) =>
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                yield* restore(runtimeTransitionPermit.take(1));
                return yield* Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  const generation = yield* Ref.get(runtimeCallbackGeneration);
                  const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
                    String(requestInput.requestId),
                  );
                  if (pending === undefined || pending.generation !== generation) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `No pending ACP runtime request ${requestInput.requestId}`,
                    });
                  }
                  const settled =
                    pending.type === "user_input"
                      ? yield* Deferred.succeed(pending.answers, requestInput.answers ?? null)
                      : requestInput.decision === undefined
                        ? yield* new ProviderAdapter.ProviderAdapterProtocolError({
                            driver,
                            detail: `ACP approval request ${requestInput.requestId} requires a decision`,
                          })
                        : yield* Deferred.succeed(pending.decision, requestInput.decision);
                  if (!settled) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `ACP runtime request ${requestInput.requestId} was already resolved`,
                    });
                  }
                  yield* awaitNativeResponseAcknowledgements([
                    [pending.transportRequestId, pending.nativeResponseAcknowledgement],
                  ]);
                  yield* Deferred.await(pending.nativeResponseAcknowledgement);
                }).pipe(Effect.ensuring(runtimeTransitionPermit.release(1)));
              }),
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver,
                    requestId: requestInput.requestId,
                    cause,
                  }),
              ),
            ),
          readThreadSnapshot: Effect.fn("AcpAdapter.readThreadSnapshot")(
            function* (snapshotInput) {
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  useProviderThreadIdentity(snapshotInput.providerThread);
                  const relaunched = yield* restartRuntimeAfterTeardownIfRequired(
                    snapshotInput.providerThread.appThreadId,
                  );
                  const sessionId = yield* nativeThreadId(driver, snapshotInput.providerThread);
                  if ((yield* Ref.get(activeSessionId)) !== sessionId) {
                    if (!capabilities.threads.canReadThreadSnapshot) {
                      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail: "ACP driver does not support session/load snapshots",
                      });
                    }
                    yield* Ref.set(snapshot, emptySnapshotState());
                    const mcpContext = yield* readMcpContext(
                      snapshotInput.providerThread.appThreadId,
                    );
                    prepareTerminalEnvironment(mcpContext, sessionId);
                    yield* Ref.set(loadingSessionId, sessionId);
                    const activated = yield* runtime
                      .loadSession(sessionId, acpMcpActivation(mcpContext))
                      .pipe(Effect.onError(() => Ref.set(loadingSessionId, null)));
                    if (relaunched) yield* runtimeStartedAfterRestart;
                    rememberTerminalEnvironment(
                      activated.sessionId,
                      yield* readMcpContext(snapshotInput.providerThread.appThreadId),
                    );
                    yield* Ref.set(activeSessionId, activated.sessionId);
                    yield* Ref.set(loadingSessionId, null);
                    yield* setActiveSessionSetup(activated);
                    yield* Ref.set(activeSelection, null);
                    yield* Ref.set(activeInteractionMode, null);
                  }
                  const state = yield* Ref.get(snapshot);
                  const messages = state.order.flatMap((key) => {
                    const message = state.messages.get(key);
                    return message === undefined ||
                      (message.text.trim().length === 0 && message.attachments.length === 0)
                      ? []
                      : [message];
                  });
                  const now = yield* DateTime.now;
                  return {
                    providerThread: {
                      ...snapshotInput.providerThread,
                      providerSessionId: input.providerSessionId,
                      status: "idle" as const,
                      updatedAt: now,
                    },
                    // Imports read only the transcript; turns reach orchestration as events.
                    messages,
                    reasoningMessageIds: [...state.reasoningIds],
                    runtimeRequests: [],
                    providerPayload: { protocol: ACP_PROTOCOL, sessionId },
                  };
                }),
              );
            },
            (effect, snapshotInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver,
                      providerThreadId: snapshotInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: (rollbackInput) =>
            runtimeTransitionPermit
              .withPermit(
                Effect.gen(function* () {
                  const currentTurn = yield* Ref.get(activeTurn);
                  if (currentTurn !== null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `Cannot roll back ACP provider thread ${rollbackInput.providerThread.id} while turn ${currentTurn.providerTurnId} is active`,
                    });
                  }
                  yield* awaitRuntimeTeardown();
                  itemIdentityVersion = 2;
                  prepareTerminalEnvironment(
                    yield* readMcpContext(rollbackInput.providerThread.appThreadId),
                  );
                  const replacement = yield* startFreshSession(
                    rollbackInput.providerThread.appThreadId,
                  ).pipe(
                    Effect.retry({
                      times: 1,
                      while: (error) =>
                        !Predicate.isTagged(error, "AcpRequestError") &&
                        !Ref.getUnsafe(continuationClosed),
                    }),
                  );
                  const now = yield* DateTime.now;
                  const { acpDelivered: _clearedDelivered, ...restNativeMetadata } =
                    rollbackInput.providerThread.nativeMetadata ?? {};
                  return {
                    providerThread: {
                      ...rollbackInput.providerThread,
                      nativeThreadRef: {
                        driver,
                        nativeId: replacement.sessionId,
                        strength: "strong" as const,
                      },
                      nativeConversationHeadRef: null,
                      nativeMetadata: {
                        ...restNativeMetadata,
                        itemIdentityVersion: 2 as const,
                      },
                      status: "idle" as const,
                      updatedAt: now,
                    },
                    messages: [],
                    runtimeRequests: [],
                  };
                }),
              )
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver,
                      providerThreadId: rollbackInput.providerThread.id,
                      checkpointId: rollbackInput.target.checkpointId,
                      cause,
                    }),
                ),
              ),
          forkThread: Effect.fn("AcpAdapter.forkThread")(
            function* (forkInput) {
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  const currentTurn = yield* Ref.get(activeTurn);
                  if (currentTurn !== null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `Cannot fork ACP provider thread ${forkInput.sourceProviderThread.id} while turn ${currentTurn.providerTurnId} is active`,
                    });
                  }
                  yield* awaitRuntimeTeardown();
                  useProviderThreadIdentity(forkInput.sourceProviderThread);
                  const relaunched = yield* restartRuntimeAfterTeardownIfRequired(
                    forkInput.sourceProviderThread.appThreadId,
                  );
                  if (!capabilities.threads.canForkThread) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "ACP driver did not negotiate session/fork",
                    });
                  }
                  const forkMeta = forkFromTurnMetaFor({
                    driver,
                    flavor,
                    canForkFromTurn: capabilities.threads.canForkFromTurn,
                    forkInput,
                  });
                  if (forkMeta === null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "ACP session/fork can only fork the current session head",
                    });
                  }
                  const sourceSessionId = yield* nativeThreadId(
                    driver,
                    forkInput.sourceProviderThread,
                  );
                  const mcpContext = yield* readMcpContext(forkInput.targetThreadId);
                  prepareTerminalEnvironment(mcpContext);
                  const forked = yield* runtime
                    .forkSession(sourceSessionId, acpMcpActivation(mcpContext), forkMeta)
                    .pipe(retireUnlessAnswered);
                  if (relaunched) yield* runtimeStartedAfterRestart;
                  rememberTerminalEnvironment(
                    forked.sessionId,
                    yield* readMcpContext(forkInput.targetThreadId),
                  );
                  yield* Ref.set(activeSessionId, forked.sessionId);
                  yield* setActiveSessionSetup(forked);
                  yield* Ref.set(activeSelection, null);
                  yield* Ref.set(activeInteractionMode, null);
                  itemIdentityVersion = 2;
                  const now = yield* DateTime.now;
                  const providerThread = makeProviderThread({
                    driver,
                    providerInstanceId: options.instanceId,
                    idAllocator,
                    appThreadId: forkInput.targetThreadId,
                    providerSessionId: input.providerSessionId,
                    nativeThreadId: forked.sessionId,
                    itemIdentityVersion: 2,
                    ...(forkInput.ownerNodeId === undefined
                      ? {}
                      : { ownerNodeId: forkInput.ownerNodeId }),
                    forkedFrom: {
                      providerThreadId: forkInput.sourceProviderThread.id,
                      ...(forkInput.providerTurnId === undefined
                        ? {}
                        : { providerTurnId: forkInput.providerTurnId }),
                    },
                    now,
                  });
                  yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                    new Map(current).set(forked.sessionId, providerThread),
                  );
                  return providerThread;
                }),
              );
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };
        return sessionRuntime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                ...(flavor.requiresSignIn?.(cause) === true ? { requiresSignIn: true } : {}),
                cause,
              }),
          ),
        ),
    ),
  });
});
