import { graphemeSegmenter } from "../utils/graphemePrefix.ts";

import type {
  OrchestrationV2ThreadLinkMetadata,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadHistoryPage,
  ProjectId,
  ServerSettings as ServerSettingsValue,
  ThreadAccountRouting,
  ThreadGroup,
} from "@onicode/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  orchestrationV2WorktreePending,
  runRanAfter,
  usageLimitBlockedRun,
} from "@onicode/shared/orchestrationV2ThreadError";
import { isListedThreadLineage, sameThreadGroup, threadIssueKeysEqual } from "@onicode/contracts";
import { canonicalizeGitCafePullRequestUrl } from "@onicode/source-control-definitions/registry";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
  threadPullRequestKeysEqual,
  legacyThreadPullRequestKey,
} from "../sourceControl/threadPullRequests.ts";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type ChatAttachment,
  CommandId,
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  MessageId,
  type NodeId,
  type ModelSelection,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2LimitRecoveryUpdate,
  type OrchestrationV2Notification,
  type OrchestrationV2ServerCommand,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
  type PullRequestWatchUntil,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ContextSourcePoint,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ContextTransferResolution,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DelegatedCompletionCohort,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  latestProviderTurnForAttempt,
  liveQuestionRequestIds,
  orchestratorMcpQuestionBlocksSend,
  isIntermediateCheckpointBaseline,
  repositoryRewindCheckpoint,
  parseGoalCommand,
  orchestrationV2RunWorkStartedAt,
  ProviderInstanceId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderInteractionMode,
  isRuntimeModeAbove,
  resolveProviderInstanceEnabled,
  resolveProjectProviderInstanceEnabled,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type ProviderDriverKind,
  RunId,
  RUN_STOPPED_BY_USER_REASON,
  RuntimeMode,
  RuntimeRequestId,
  ThreadLinkedPullRequest,
  ThreadId,
  TurnItemId,
  TrimmedNonEmptyString,
  managedRuntimeModeCeilingMessage,
  USER_INPUT_NONE_SELECTED_ANSWER,
} from "@onicode/contracts";
import * as KeyedLock from "@onicode/shared/KeyedLock";
import { routineSpan } from "@onicode/shared/routineSpan";
import { threadSkillOverridesEqual, threadToolOverridesEqual } from "@onicode/shared/agentTools";
import { modelSelectionsEqual } from "@onicode/shared/model";
import { countProjectMonogramGraphemes } from "@onicode/shared/projectMonogram";
import { expandAssistantCitationsForProvider } from "@onicode/shared/assistantCitations";
import { modelSwitchSince } from "./modelSwitch.ts";
import {
  contextBoundaryOrdinal,
  readFreshRunUserMessages,
  conversationRuns,
  scheduledConversationStart,
  scheduledFreshRunOrdinals,
} from "./contextBoundary.ts";
import {
  appendContextHandoffId,
  buildHandoffTurnItem,
  conversationProviderThread,
  dispatchProviderThread,
  FRESH_CONTEXT_DETACH_REASON,
  handoffRuns,
  handoffSourceEndpoints,
  isCompatibleContinuationKey,
  isHandoffSourceRun,
  lastDeliveredRunForProviderThread,
  providerThreadPredatesBoundary,
  queuedRunTargetProviderThread,
  rootProviderThreadsForProvider,
  runInWokenConversation,
  sessionProviderThreadForProvider,
  sessionsReleasedByFreshContext,
  shouldPrepareLegacyImportHandoff,
  sideConversationRunIds,
  uniqueSessions,
  wakeParentRunId,
  wokenSessionStart,
} from "./ConversationRouting.ts";
import { isPlaceholderThreadTitle } from "./placeholderThreadTitle.ts";
import { canRefreshGeneratedTitle } from "./threadTitleRefresh.ts";
import { combinePullRequestWatchWakes, type PullRequestWatchWake } from "./pullRequestWatch.ts";
import { outputRequestProblem } from "./runOutput.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { withoutParentSpan } from "../serverActivation.ts";
import { recordThreadOpen } from "@onicode/shared/paletteSearch";
import { isSlashCommand } from "@onicode/shared/composerTrigger";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@onicode/shared/composerContextReferences";
import { voiceMessageDuration } from "@onicode/shared/speech";
import {
  backgroundSubagentLiveRunId,
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  CODE_EXEC_NATIVE_ID_PREFIX,
  codeExecIdOfTurnItem,
  derivePendingBackgroundWork,
  pendingBackgroundTurnItems,
} from "@onicode/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectStore from "./ProjectStore.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { hubExecIdOf, hubExecSessionId } from "../codeMode/hubExecSession.ts";
import {
  CanRememberProjectApproval,
  CommandPolicyV2,
  followUpOwnerRun,
  goalCommandStopsActiveRun,
  isActiveRun,
  isNativeMaintenanceCommand,
  providerSwitchWaitsForTurn,
  providerTurnCapabilities,
  resolveMessageDispatch,
  resolveMessageDispatchIntent,
  unattendedSteerAllowed,
} from "./CommandPolicy.ts";
import { CommandReceiptStoreV2, type CommandReceiptV2 } from "./CommandReceiptStore.ts";
import {
  ContextHandoffServiceV2,
  nativeSessionHoldsImportedHistory,
  readForkHistoryItems,
  readInheritedHandoffItems,
  readSideChatDigest,
  visibleConversationItems,
  visibleDeltaRunOrdinals,
} from "./ContextHandoffService.ts";
import { notificationTurnItem } from "@onicode/provider-core/server/notification";
import {
  cancelledBeforeStart,
  continuationFailedBeforePrompt,
  continuationStartRetryDelayMs,
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  isProviderExitContinuationSource,
  isRestartContinuationSource,
  latestContinuation,
  runOutcome,
  stopChecksRestartContinuation,
} from "./RestartBackgroundNote.ts";
import {
  delegatedTaskQuestionMessageId,
  isBufferedProviderNotification,
  isUndeliveredMailboxSteer,
} from "./NotificationMailbox.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { withCommandMetrics } from "../observability/Metrics.ts";
import {
  recoveryAttemptBucket,
  recoveryEpisodeDurationMs,
  walkContinuationChain,
} from "./RecoveryBudget.ts";
import type { OrchestrationEffectRequestV2, PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
  narrowToCeiling,
  type RuntimeModeCeiling,
  runtimeModeCeilingRefusal,
  threadsStartingWork,
} from "./DispatchModeLimit.ts";
import {
  applyToProjection,
  emptyProjection,
  isSnoozed,
  threadShellFromProjection,
  ProjectionStoreV2,
  type ProjectionRecordField,
  type ProjectionTimelinePage,
  type ProjectionTimelinePageOptions,
  type ProjectionRecordFilter,
  type ProjectionRecords,
  type ProjectionCheckpointContext,
  type OlderSettledThreadsListing,
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type OlderSettledThreadsQuery,
  type ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import { makeProviderFailure } from "@onicode/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import { makeInterruptResultTurnItem } from "./runInterruptResult.ts";
import { BackgroundCompactions } from "./BackgroundCompactionService.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import {
  isAutomaticCompletionRun,
  nextQueuedRun as nextUnheldQueuedRun,
  queuedRunsInDeliveryOrder,
} from "./QueuedRunOrder.ts";
import { isRuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
  makeSubagentChildThread,
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
  subagentThreadTitle,
} from "@onicode/provider-core/server/subagentProjection";
import {
  forkableSourceRunStatusError,
  isForkableSourceRunStatus,
  ThreadForkServiceV2,
} from "./ThreadForkService.ts";
import { canShareGroup, newGroupFor } from "./threadGroups.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import type * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import { ProviderPoolRouter } from "../provider/ProviderPoolRouter.ts";
import { classifyPoolFailureSignal } from "../provider/poolFailureClassifier.ts";
import { buildFailoverContinuationPrompt } from "@onicode/provider-core/server/handoffBudget";
import { NEW_THREAD_TITLE } from "@onicode/shared/threadTitles";
import { limitRecoveryCommand, normalizeLimitRecoveryReset } from "./usageLimitRecovery.ts";

function walkFailoverChain(
  run: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<OrchestrationV2Run> {
  const byId = new Map(runs.map((entry) => [entry.id, entry]));
  const chain: Array<OrchestrationV2Run> = [];
  const seen = new Set<RunId>();
  let cursor: OrchestrationV2Run | undefined = run;
  while (cursor !== undefined && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.unshift(cursor);
    cursor =
      cursor.failoverContinuationOfRunId === undefined
        ? undefined
        : byId.get(cursor.failoverContinuationOfRunId);
  }
  return chain;
}

function threadPromptCacheSignals(projection: {
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly thread: Pick<OrchestrationV2AppThread, "activeProviderThreadId">;
}): {
  readonly promptCacheExpiresAtMs: number | null;
  readonly lastTurnCompletedAtMs: number | null;
  readonly nativeThreadInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly contextFitsHandoffBudget: boolean;
} {
  let promptCacheExpiresAtMs: number | null = null;
  let lastTurnCompletedAtMs: number | null = null;
  let latestUsedTokens = 0;
  for (let i = projection.providerTurns.length - 1; i >= 0; i--) {
    const turn = projection.providerTurns[i]!;
    if (turn.providerThreadId !== projection.thread.activeProviderThreadId) continue;
    if (lastTurnCompletedAtMs === null && turn.completedAt !== null) {
      lastTurnCompletedAtMs = DateTime.toEpochMillis(turn.completedAt);
    }
    if (turn.tokenUsage) {
      if (latestUsedTokens === 0) latestUsedTokens = turn.tokenUsage.usedTokens;
      if (promptCacheExpiresAtMs === null && turn.tokenUsage.promptCacheExpiresAt) {
        const parsed = Date.parse(turn.tokenUsage.promptCacheExpiresAt);
        if (Number.isFinite(parsed)) promptCacheExpiresAtMs = parsed;
      }
    }
    if (lastTurnCompletedAtMs !== null && promptCacheExpiresAtMs !== null) break;
  }
  const nativeThreadInstanceIds = new Set<ProviderInstanceId>();
  for (const pt of projection.providerThreads) {
    if (pt.nativeThreadRef !== null) {
      nativeThreadInstanceIds.add(pt.providerInstanceId);
    }
  }
  // 24k tokens comfortably fits inside the upgraded handoff budget with room for the side-effect
  // ledger, diffs, and prompt framing without dropping turns on cross-account snap-back.
  const contextFitsHandoffBudget = latestUsedTokens <= 24_000;
  return {
    promptCacheExpiresAtMs,
    lastTurnCompletedAtMs,
    nativeThreadInstanceIds,
    contextFitsHandoffBudget,
  };
}

const isMessageQuestionAnswer = Schema.is(
  Schema.Union([TrimmedNonEmptyString, Schema.NonEmptyArray(TrimmedNonEmptyString)]),
);

function formatQuestionReplyText(
  question: {
    readonly options: ReadonlyArray<{
      readonly label: string;
      readonly value?: string | undefined;
    }>;
  },
  answer: string | ReadonlyArray<string>,
): string {
  const resolve = (entry: string) =>
    question.options.find((option) => option.value === entry)?.label ?? entry;
  return (typeof answer === "string" ? resolve(answer) : answer.map(resolve).join(", ")).trim();
}

export class OrchestratorDispatchError extends Schema.TaggedError<OrchestratorDispatchError>()(
  "OrchestratorDispatchError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to dispatch orchestration command ${this.commandType} (${this.commandId}).`;
  }
}

export class OrchestratorThreadAlreadyExistsError extends Schema.TaggedError<OrchestratorThreadAlreadyExistsError>()(
  "OrchestratorThreadAlreadyExistsError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} already exists. Use a new thread id.`;
  }
}

export class OrchestratorCommandRejectedError extends Schema.TaggedError<OrchestratorCommandRejectedError>()(
  "OrchestratorCommandRejectedError",
  { commandId: CommandId, commandType: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Orchestration command ${this.commandType} (${this.commandId}) was rejected before commit.`;
  }
}

export class OrchestratorProjectionError extends Schema.TaggedError<OrchestratorProjectionError>()(
  "OrchestratorProjectionError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to load orchestration projection for thread ${this.threadId}.`;
  }
}

const isOrchestratorProjectionError = Schema.is(OrchestratorProjectionError);

export class OrchestratorDomainEventStreamError extends Schema.TaggedError<OrchestratorDomainEventStreamError>()(
  "OrchestratorDomainEventStreamError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed while streaming orchestration domain events.";
  }
}

export class OrchestratorProviderAdapterError extends Schema.TaggedError<OrchestratorProviderAdapterError>()(
  "OrchestratorProviderAdapterError",
  {
    commandId: CommandId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider adapter failed while dispatching orchestration command ${this.commandId}.`;
  }
}

export class OrchestratorSubagentThreadReadOnlyError extends Schema.TaggedError<OrchestratorSubagentThreadReadOnlyError>()(
  "OrchestratorSubagentThreadReadOnlyError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return "This subagent is run by its provider and cannot take messages. Message the parent thread instead.";
  }
}

/** The thread is moving, or has moved, to a linked environment and takes no new turns here. */
export class OrchestratorThreadMovedError extends Schema.TaggedError<OrchestratorThreadMovedError>()(
  "OrchestratorThreadMovedError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    label: Schema.String,
    state: Schema.Literals(["departing", "departed"]),
  },
) {
  override get message(): string {
    return this.state === "departed"
      ? `This thread moved to ${this.label}. Continue it there.`
      : `This thread is moving to ${this.label}.`;
  }
}

export class OrchestratorThreadAboveModeLimitError extends Schema.TaggedError<OrchestratorThreadAboveModeLimitError>()(
  "OrchestratorThreadAboveModeLimitError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    mode: Schema.Literals(["runtime", "interaction"]),
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} now runs in ${this.runtimeMode}/${this.interactionMode} mode, above what this caller may change.`;
  }
}

export class OrchestratorProviderSelectionBusyError extends Schema.TaggedError<OrchestratorProviderSelectionBusyError>()(
  "OrchestratorProviderSelectionBusyError",
  { commandId: CommandId, threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} has an active turn. Wait for it to finish, then retry the provider selection change.`;
  }
}

/** An agent's steer into a turn that waits on a live question, which the message never reaches. */
export class OrchestratorSteerBlockedByQuestionError extends Schema.TaggedError<OrchestratorSteerBlockedByQuestionError>()(
  "OrchestratorSteerBlockedByQuestionError",
  { commandId: CommandId, threadId: ThreadId, requestIds: Schema.Array(RuntimeRequestId) },
) {
  override get message(): string {
    return orchestratorMcpQuestionBlocksSend(this.threadId, this.requestIds);
  }
}

const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);

// A turn report's own promotion of a parked steer, as opposed to the user's "Steer now".
const isDeferredSteerPromotion = (commandId: CommandId) =>
  String(commandId).startsWith("command:deferred-steer:");

/** The ceiling refusal under however many dispatch errors wrapped it on the way out. */
function runtimePolicyCeilingCause(error: unknown) {
  let current = error;
  while (isOrchestratorDispatchError(current)) current = current.cause;
  return isRuntimePolicyAboveCeilingError(current) ? current : undefined;
}

export class OrchestratorRuntimeModeAboveCeilingError extends Schema.TaggedError<OrchestratorRuntimeModeAboveCeilingError>()(
  "OrchestratorRuntimeModeAboveCeilingError",
  {
    commandId: CommandId,
    threadId: ThreadId,
    refused: Schema.Literals(["mode", "turn"]),
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    const limit = managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode);
    return this.refused === "turn" ? `${limit} Switch this thread's mode to continue.` : limit;
  }
}

export class OrchestratorCommandPreviouslyRejectedError extends Schema.TaggedError<OrchestratorCommandPreviouslyRejectedError>()(
  "OrchestratorCommandPreviouslyRejectedError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Command ${this.commandId} was previously rejected: ${this.detail}`;
  }
}

export class OrchestratorCommandIdConflictError extends Schema.TaggedError<OrchestratorCommandIdConflictError>()(
  "OrchestratorCommandIdConflictError",
  {
    commandId: CommandId,
    commandType: Schema.String,
    receiptThreadId: ThreadId,
    commandThreadId: ThreadId,
  },
) {
  override get message(): string {
    return `Command ${this.commandId} was already handled for thread ${this.receiptThreadId} and cannot be replayed for ${this.commandThreadId}.`;
  }
}

export const OrchestratorV2Error = Schema.Union([
  OrchestratorDispatchError,
  OrchestratorThreadAlreadyExistsError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorProviderAdapterError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandIdConflictError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorThreadMovedError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorRuntimeModeAboveCeilingError,
  OrchestratorSteerBlockedByQuestionError,
]);
export type OrchestratorV2Error = typeof OrchestratorV2Error.Type;

type RunInterruptCommand = Extract<OrchestrationV2Command, { readonly type: "run.interrupt" }> & {
  readonly allowAlreadySettled?: true;
};
type DispatchCommand =
  | Exclude<OrchestrationV2ServerCommand, { readonly type: "run.interrupt" }>
  | RunInterruptCommand;

export interface OrchestratorV2DispatchResult {
  readonly sequence: number;
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  /** The command id was already accepted; analytics skip it. */
  readonly replayed?: true;
}

export interface OrchestratorV2Shape {
  readonly resumeQueuedRuns: Effect.Effect<number, OrchestratorV2Error>;
  readonly recoverDelegatedTasks: Effect.Effect<void>;
  readonly recoverDelegatedTask: (
    threadId: ThreadId,
    options?: {
      readonly sourceRunId?: RunId;
      readonly completedRunId?: RunId;
      readonly settledSteer?: {
        readonly messageId: MessageId;
        readonly providerTurnId: ProviderTurnId;
      };
    },
  ) => Effect.Effect<void, OrchestratorProjectionError>;
  /** Commits cancellation with the child's Stop after descendants accept stopping. */
  readonly cancelDelegatedTask: <E, R>(input: {
    readonly parentThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>;
    readonly stopDescendants: (
      dispatch: OrchestratorV2Shape["dispatch"],
    ) => Effect.Effect<void, E, R>;
  }) => Effect.Effect<void, E | OrchestratorV2Error, R>;
  readonly delegatedTaskResultPending: (
    childThreadId: ThreadId,
    taskId?: NodeId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  readonly interruptRunFollowingRestart: (
    command: Extract<OrchestrationV2Command, { readonly type: "run.interrupt" }>,
  ) => Effect.Effect<
    { readonly run: OrchestrationV2Run; readonly dispatch?: OrchestratorV2DispatchResult },
    OrchestratorV2Error
  >;
  readonly restartContinuationPending: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
  /** Declined continuations emit no thread event; this still wakes waiters. */
  readonly awaitRestartContinuation: (run: OrchestrationV2Run) => Effect.Effect<void>;
  /** A capture that gives up emits no thread event; this still wakes waiters. */
  readonly awaitLatestRunCapture: (threadId: ThreadId) => Effect.Effect<void>;
  /** The task's turn ended, but its work goes on until its turn-end capture lands. */
  readonly delegatedTaskAwaitsCapture: (
    childThreadId: ThreadId,
    taskId: NodeId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /** A steer that misses its turn moves its message to another run once the worker settles it. */
  readonly steerDeliveryPending: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<boolean>;
  /**
   * Transitions a provider thread's status under the per-thread lock through the orchestration
   * event sink, returning `{ previousStatus, updatedAt }` when updated or `null` when skipped
   * (missing, active/live when `requireIdle` is set, outside `expectedStatuses`, or `updatedAt` mismatch).
   */
  readonly transitionProviderThreadStatus?: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly nextStatus: OrchestrationV2ProviderThread["status"];
    readonly expectedStatuses?: ReadonlyArray<OrchestrationV2ProviderThread["status"]>;
    readonly expectedUpdatedAt?: DateTime.Utc;
    readonly requireIdle?: boolean;
  }) => Effect.Effect<
    {
      readonly previousStatus: OrchestrationV2ProviderThread["status"];
      readonly updatedAt: DateTime.Utc;
    } | null,
    OrchestratorProjectionError
  >;
  readonly awaitSteerDelivery: (threadId: ThreadId, messageId: MessageId) => Effect.Effect<void>;
  readonly dispatch: (
    command: DispatchCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
  readonly autoArmLimitRecovery: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
  }) => Effect.Effect<void, OrchestratorV2Error>;
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "deferred-turns" | "work" | "detached" | "detached-turns",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, OrchestratorV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, OrchestratorProjectionError>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
    OrchestratorV2Error
  >;
  readonly getTranscriptByteFloor: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, OrchestratorV2Error>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, OrchestratorV2Error>;
  readonly getWorkspaceMoveBlocker: (
    records: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
  ) => Effect.Effect<"unfinished-work" | "checkpoint-capture" | null, OrchestratorProjectionError>;
  readonly hasUnsettledCheckpointCapture: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  readonly hasUnreadSteer: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /** Wait for all in-flight steers, or one message and the checkpoint blocking its requeue. */
  readonly awaitActiveSteerDelivery: (
    threadId: ThreadId,
    delivery?: { readonly messageId: MessageId; readonly runId: RunId },
  ) => Effect.Effect<void>;
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorV2Error>;
  readonly findAppOwnedTaskThreadId: (
    taskId: NodeId,
  ) => Effect.Effect<ThreadId | null, OrchestratorV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, OrchestratorV2Error>;
  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: Parameters<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>[1],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>>,
    OrchestratorV2Error
  >;
  readonly getPullRequestSnapshot: (
    options: Parameters<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getAgentAwarenessSnapshot: (
    threadId?: ThreadId,
    options?: Parameters<ProjectionStoreV2["Service"]["getAgentAwarenessSnapshot"]>[1],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getAgentAwarenessSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    OrchestratorV2Error
  >;
  readonly countThreads: () => Effect.Effect<number, OrchestratorV2Error>;
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    OrchestratorV2Error
  >;
  readonly listActiveThreads: (
    projectId?: ProjectId,
    liveCandidatesOnly?: boolean,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, OrchestratorV2Error>;
  readonly listOlderSettledThreads: (
    query: OlderSettledThreadsQuery,
  ) => Effect.Effect<OlderSettledThreadsListing, OrchestratorV2Error>;
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>,
    OrchestratorV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, OrchestratorV2Error>;
  /** Titles of the given threads that exist, archived ones included. */
  readonly getThreadLinkMetadata: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>, OrchestratorV2Error>;
  readonly getThreadTitles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, string>, OrchestratorV2Error>;
  readonly getThreadEventSequence: (
    threadId: ThreadId,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getLatestEventSequence: Effect.Effect<number, OrchestratorV2Error>;
  readonly streamStoredEvents: Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  /** Events arrive projected for the wire and shared by every subscriber; never mutate them. */
  readonly streamStoredEventsFrom: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly throughSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    readonly bounded?: boolean;
  }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  readonly streamDomainEvents: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
  /** Unbounded like `streamDomainEvents`, replaying from `afterSequence` first. */
  readonly streamDomainEventsFrom: (
    afterSequence: number,
  ) => Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
}

export class OrchestratorV2 extends Context.Service<OrchestratorV2, OrchestratorV2Shape>()(
  "onicode/orchestration-v2/Orchestrator/OrchestratorV2",
) {}

/** An import has no runs to name its source, so its handoff names the provider thread that held it. */
function legacyImportSource(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "contextHandoffs" | "runs"
  >,
  targetProviderThreadId: OrchestrationV2ProviderThread["id"],
) {
  // Only the session imported with the history; a switch handed a copy has no run that completed.
  const source = projection.providerThreads.find(
    (candidate) =>
      candidate.id !== targetProviderThreadId &&
      candidate.ownerNodeId === null &&
      nativeSessionHoldsImportedHistory(projection, candidate) &&
      !projection.contextHandoffs.some(
        (handoff) =>
          handoff.strategy === "manual_context" && handoff.toProviderThreadId === candidate.id,
      ),
  );
  if (source === undefined) {
    return { providerThreadIds: [], instanceIds: [], modelSelections: [] };
  }
  const threadModelSelection = projection.thread.modelSelection;
  return {
    providerThreadIds: [source.id],
    instanceIds: [source.providerInstanceId],
    // Selection commands may already have moved the thread to the target.
    modelSelections:
      threadModelSelection.instanceId === source.providerInstanceId ? [threadModelSelection] : [],
  };
}

/** The messages queued ahead of a queued run, in queue order. */
function messagesQueuedAhead(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
  runId: RunId,
): ReadonlyArray<MessageId> {
  const queued = projection.runs
    .filter((run) => run.status === "queued")
    .toSorted(
      (left, right) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
  const index = queued.findIndex((run) => run.id === runId);
  return (index === -1 ? queued : queued.slice(0, index)).map((run) => run.userMessageId);
}

/** Run ordinals can skip values: a queued run moves past newer runs when it starts. */
function nextRunOrdinal(projection: Pick<OrchestrationV2ThreadProjection, "runs">): number {
  return projection.runs.reduce((max, run) => Math.max(max, run.ordinal), 0) + 1;
}

/**
 * Stamp at wake start; queued prompts lack start times and delegated results jump the queue.
 * Auto-drained agent messages continue active work; explicit queue starts reset it.
 */
function wakeWorkStartedAt(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
  trigger: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "senderThreadId"
  > & {
    readonly notification?: unknown;
    readonly delegatedCompletion?: unknown;
    readonly restartContinuationOfRunId?: RunId | undefined;
  },
  delivery: "immediate" | "automatic-queue" | "explicit-queue" = "immediate",
): Pick<OrchestrationV2Run, "workStartedAt"> {
  if (
    trigger.notification === undefined &&
    trigger.delegatedCompletion === undefined &&
    trigger.restartContinuationOfRunId === undefined &&
    !(
      trigger.createdBy === "agent" &&
      trigger.creationSource === "mcp" &&
      trigger.senderThreadId !== undefined &&
      (delivery === "automatic-queue" ||
        (delivery === "immediate" &&
          projection.subagents.some(
            (subagent) =>
              subagent.origin === "app_owned" && subagent.childThreadId === trigger.senderThreadId,
          )))
    )
  ) {
    return {};
  }
  const previous = projection.runs
    .flatMap((run) => (run.startedAt === null ? [] : [{ run, startedAt: run.startedAt }]))
    .toSorted(
      (left, right) =>
        DateTime.Order(right.startedAt, left.startedAt) || right.run.ordinal - left.run.ordinal,
    )[0]?.run;
  return previous === undefined ? {} : { workStartedAt: orchestrationV2RunWorkStartedAt(previous) };
}

function agentSenderKey(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "senderThreadId" | "linkedSender"
  >,
): string | undefined {
  if (message.createdBy !== "agent") return undefined;
  if (message.linkedSender !== undefined) {
    return `linked:${message.linkedSender.environmentId}:${message.linkedSender.threadId}`;
  }
  return message.senderThreadId !== undefined ? `thread:${message.senderThreadId}` : "unnamed";
}

const threadPullRequestLinksEqual = Schema.toEquivalence(Schema.NullOr(ThreadLinkedPullRequest));

/** Unfinished runs (including queued) or open requests block moving a thread to another project. */
export function threadHasUnfinishedWork(records: {
  readonly runs: ReadonlyArray<{ readonly status: string }>;
  readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
}): boolean {
  return (
    records.runs.some(
      (run) =>
        run.status !== "completed" &&
        run.status !== "failed" &&
        run.status !== "cancelled" &&
        run.status !== "interrupted" &&
        run.status !== "rolled_back",
    ) || records.runtimeRequests.some((request) => request.status === "pending")
  );
}

function commandThreadId(command: OrchestrationV2ServerCommand): ThreadId {
  switch (command.type) {
    case "thread.create":
    case "thread.archive":
    case "thread.unarchive":
    case "thread.delete":
    case "thread.settle":
    case "thread.auto-settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.auto-settle.set":
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.tag.set":
    case "thread.group.set":
    case "thread.tool-overrides.set":
    case "thread.visit":
    case "thread.mark-unread":
    case "thread.metadata.update":
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync":
    case "thread.issue.link":
    case "thread.issue.unlink":
    case "thread.pull-request.watch":
    case "thread.pull-request-watch.sync":
    case "thread.pull-request-watch.checks-reopen":
    case "thread.pull-request.sync":
    case "thread.title.regeneration.complete":
    case "thread.title.refresh":
    case "thread.workspace.move":
    case "thread.project.adopt-folder":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
    case "thread.model-selection.set":
    case "provider-session.detach":
    case "message.dispatch":
    case "notification.delivery.accept":
    case "prepared-run.release":
    case "prepared-run.progress":
    case "prepared-run.fail":
    case "prepared-run.retry":
    case "subagent.stop":
    case "code-exec.stop":
    case "run.interrupt":
    case "run.output.submit":
    case "queued-message.promote-to-steer":
    case "steer.send-now":
    case "queued-run.start":
    case "queued-run.steer-target-ended":
    case "queue.resume":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "runtime-request.delivery.fail":
    case "thread.user-input.dismiss":
    case "checkpoint.rollback":
    case "checkpoint.rollback.fail":
    case "thread.background-work.settle":
    case "thread.interrupt.unresponsive":
    case "thread.stop":
    case "thread.handoff.update":
    case "thread.link-origin.adopt":
    case "provider.switch":
      return command.threadId;
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.start":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "thread.created.record":
      return command.parentThreadId;
    case "secret_request.record":
    case "link_request.record":
    case "handoff_request.record":
    case "code_exec_request.record":
    case "code_exec.record":
      return command.threadId;
    case "thread.fork":
    case "thread.merge_back":
      return command.targetThreadId;
  }
}

// Validate before resolving the request: adapters may otherwise coerce unusable answers.
const decodeUserInputAnswers = Schema.decodeUnknownEffect(
  Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.String,
      Schema.Array(Schema.String),
      Schema.Struct({ answers: Schema.Array(Schema.String) }),
    ]),
  ),
);

function pendingThreadTitleGenerationEffect(
  commandId: CommandId,
  threadId: ThreadId,
  kind:
    | { readonly type: "initial"; readonly messageId: MessageId }
    | { readonly type: "regenerate" | "refresh" },
): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${commandId}:thread-title.generate`,
    commandId,
    threadId,
    request: { type: "thread-title.generate", kind },
  };
}

// Clients seed a new thread with its first message, and empty threads start as "New thread" or
// an agent's placeholder. Any other title on a thread without messages was chosen on purpose,
// unless it is a `/compact` that named the thread it opened.
// A fork or side chat starts with a title its first message replaces, so only a rename keeps it.
function hasTitleSetBeforeFirstMessage(
  thread: OrchestrationV2AppThread,
  titleSeed: string | undefined,
): boolean {
  if (thread.titleRenamed === true) return true;
  if (thread.generatedTitle != null) return false;
  const title = thread.title.trim();
  return (
    thread.forkedFrom === null &&
    thread.lineage.sideChat !== true &&
    title.length > 0 &&
    title !== NEW_THREAD_TITLE &&
    !isPlaceholderThreadTitle(title) &&
    !isNativeMaintenanceCommand({ text: title, attachments: [] }) &&
    title !== titleSeed?.trim()
  );
}

function delegatedTasksStopEffect(command: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly reason?: string | undefined;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${command.commandId}:delegated-tasks.stop`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: {
      type: "delegated-tasks.stop",
      ...(command.reason === undefined ? {} : { reason: command.reason }),
    },
  };
}

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";
// Each pass that finds a notice still unread, or read and unaccepted, sends the same id again.
const UNREAD_STEER_COMMAND_PREFIX = "command:unread-steer:";
const READ_RESULT_COMMAND_PREFIX = "command:mailbox-read:";
/** How long automatic settlement waits for a queued turn to start. */
export const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1_000;
const RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE =
  "Onicode could not confirm that your answer reached the agent. If the run stays stuck, stop it and try again.";

function withoutPreparationResult(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
) {
  const { output: _output, exitCode: _exitCode, outputIndicatesFailure: _failure, ...rest } = item;
  return rest;
}

/** Stop ended this task, so its result is not delivered to the parent agent. */
function cancelledAppOwnedTask(
  task: OrchestrationV2Subagent,
  now: DateTime.Utc,
): OrchestrationV2Subagent {
  return {
    ...task,
    status: "cancelled",
    completedAt: now,
    updatedAt: now,
    completionDelivery: { state: "disposed", observedByRunId: null },
  };
}

function askedForLinkedMachine(
  card: Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>,
  linked: Extract<OrchestrationV2InternalCommand, { readonly type: "link_request.record" }>,
): boolean {
  if (card.requestedAccess !== linked.requestedAccess) return false;
  if (card.environmentId !== undefined) return card.environmentId === linked.linkedEnvironmentId;
  if (card.url !== undefined) return linked.url !== undefined && card.url === linked.url;
  const normalize = (text: string | undefined) => text?.trim().toLowerCase() ?? "";
  const hint = normalize(card.hint);
  return hint !== "" && hint === normalize(linked.hint) && hint === normalize(linked.linkedLabel);
}

// A workspace change detaches the session, which can settle the calling run at once. Queuing its
// follow-up in a later command would let a delegated task report its result before that exists.
function metadataUpdateContinuation(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  return command.continuation === undefined
    ? undefined
    : {
        type: "message.dispatch",
        commandId: command.commandId,
        threadId: command.threadId,
        messageId: command.continuation.messageId,
        text: command.continuation.text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      };
}

function accountRoutingsEqual(
  left: ThreadAccountRouting | null | undefined,
  right: ThreadAccountRouting | null | undefined,
): boolean {
  const a = left ?? null;
  const b = right ?? null;
  if (a === null || b === null) return a === b;
  return a.mode === b.mode && a.poolId === b.poolId;
}

function resolveNextAccountRouting(
  current: ThreadAccountRouting | null | undefined,
  incoming: ThreadAccountRouting | null | undefined,
  prevInstanceId: ProviderInstanceId,
  nextInstanceId: ProviderInstanceId,
): ThreadAccountRouting | null | undefined {
  if (incoming === null) return null;
  if (incoming !== undefined) return incoming;
  if (current == null) return current;
  // Older clients omit accountRouting: preserve Auto when they keep the current instance,
  // and pin if they explicitly switch to a different instance.
  if (prevInstanceId === nextInstanceId) return current;
  return { ...current, mode: "pinned" as const };
}

// A later command for the first message would leave the new thread committed with no run,
// and every client would show it idle until that command landed.
function threadCreateInitialMessage(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  if (command.initialMessage === undefined) return undefined;
  const { workspaceStrategy, ...message } = command.initialMessage;
  return {
    ...message,
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    modelSelection: command.modelSelection,
    ...(command.accountRouting === undefined ? {} : { accountRouting: command.accountRouting }),
    dispatchMode:
      workspaceStrategy === undefined
        ? { type: "start_immediately" }
        : { type: "defer_start", workspaceStrategy },
    createdBy: command.createdBy,
    creationSource: command.creationSource,
  };
}

// Provider wakes can start follow-up work; monitor updates only report progress.
// Dispatch takes the parent's lock for follow-ups because intake writes the parent.
function mayStartSubagentFollowup(
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean {
  if (
    command.scheduledTaskId !== undefined ||
    command.restartContinuationOfRunId !== undefined ||
    command.failoverContinuationOfRunId !== undefined
  )
    return false;
  if (isCompactionCommandMessage({ role: "user", ...command })) return false;
  if (command.notification !== undefined)
    return (
      command.notification.source.kind !== "monitor" || command.notification.outcome !== "updated"
    );
  return (
    command.createdBy === "user" ||
    command.creationSource === "mcp" ||
    command.usageLimitContinuationOfRunId !== undefined
  );
}

/** Waiting runs only drain post-terminal output; their agent turn is over and still needs a wake. */
function isLiveRun(run: OrchestrationV2Run): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

function hasLiveRun(projection: Pick<OrchestrationV2ThreadProjection, "runs">): boolean {
  return projection.runs.some(isLiveRun);
}

function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: previous, endedWatch, ...rest } = link;
  if (watch !== undefined) return { ...rest, watch };
  const ended = previous ?? endedWatch;
  return ended === undefined ? rest : { ...rest, endedWatch: ended };
}

function syncedPullRequestWatch(
  existing: ThreadPullRequestWatch | undefined,
  command: {
    readonly watch: ThreadPullRequestWatch | null;
    readonly checksPendingBefore?: boolean | undefined;
  },
): ThreadPullRequestWatch | undefined {
  if (command.watch === null) return undefined;
  // Only the agent sets `until`, so a read in flight keeps what the watch has now.
  const watch = withUntil(command.watch, existing?.until ?? "checks");
  // A push cleared the answer while this read was in flight, so its answer is the old head's.
  if (command.checksPendingBefore === undefined || existing?.checksPending !== undefined) {
    return watch;
  }
  return withoutChecksAnswer(watch);
}

function withUntil(
  watch: ThreadPullRequestWatch,
  until: PullRequestWatchUntil | undefined,
): ThreadPullRequestWatch {
  if (until === undefined || until === (watch.until ?? "checks")) return watch;
  if (until === "merged") return { ...watch, until };
  const { until: _checks, ...rest } = watch;
  return rest;
}

const withoutChecksAnswer = (
  { checksPending: _answer, ...watch }: ThreadPullRequestWatch,
  pushedAt?: string,
): ThreadPullRequestWatch => (pushedAt === undefined ? watch : { ...watch, pushedAt });

/**
 * Links stored before a forge's key canonicalization widened (a TanStack Source companion
 * repository) can name one pull request twice. One link stands for all of them in the first
 * one's place: a visible one if any is, keeping a watch any of them holds.
 */
export function foldDuplicatesInto(
  existing: ThreadPullRequestLink,
  links: ReadonlyArray<ThreadPullRequestLink>,
): {
  readonly existing: ThreadPullRequestLink;
  readonly links: ReadonlyArray<ThreadPullRequestLink>;
} {
  const duplicates = links.filter(
    (link) => link !== existing && threadPullRequestKeysEqual(link, existing),
  );
  if (duplicates.length === 0) return { existing, links };
  const group = [existing, ...duplicates];
  const kept = group.find((link) => link.source !== "stack-dismissed") ?? existing;
  const watch = kept.watch ?? group.find((link) => link.watch !== undefined)?.watch;
  const survivor = watch === kept.watch ? kept : withPullRequestWatch(kept, watch);
  return {
    existing: survivor,
    links: links.flatMap((link) =>
      link === existing ? [survivor] : duplicates.includes(link) ? [] : [link],
    ),
  };
}

function legacyPullRequestLink(
  thread: OrchestrationV2AppThread,
  linked: ThreadLinkedPullRequest,
  now: DateTime.Utc,
): ThreadPullRequestLink {
  const key = legacyThreadPullRequestKey(linked);
  const existing = threadPullRequestsOf(thread).find((link) =>
    threadPullRequestKeysEqual(link, key),
  );
  return withPullRequestWatch(
    {
      ...key,
      url: canonicalizeGitCafePullRequestUrl(linked.url),
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
      ...(existing?.repositoryWebUrl !== undefined && {
        repositoryWebUrl: existing.repositoryWebUrl,
      }),
      ...(existing?.endedWatch && { endedWatch: existing.endedWatch }),
    },
    existing?.watch,
  );
}

const DELEGATED_RESULT_INLINE_BYTES = 16_000;

function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): string {
  let remainingBytes = DELEGATED_RESULT_INLINE_BYTES;
  return taskIds
    .map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      // A follow-up gets a fresh task id; the child thread links it to the task delegate_task returned.
      const remote = task?.remoteChild;
      const thread =
        task?.childThreadId != null
          ? ` in child thread ${task.childThreadId}`
          : remote === undefined
            ? ""
            : ` in thread ${remote.threadId} on linked environment ${remote.label} (${remote.environmentId})`;
      const label = `Delegated task ${taskId}${task?.title == null ? "" : ` (${task.title})`}${thread}${task === undefined ? " reached a terminal state" : ` [${task.status}]`}`;
      if (task?.result != null) {
        const detail = `${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          return detail;
        }
      }
      return `${label}. Use task_status with taskId ${taskId} to read the result.`;
    })
    .join("\n\n");
}

/** The `restore` of an `uninterruptibleMask`, or the effect as is outside one. */
type AfterCommitRestore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
const asIs: AfterCommitRestore = (effect) => effect;

// Startup recovery settles whatever is still missed after this window.
const afterCommitRetrySchedule = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.upTo({ duration: Duration.hours(1) }),
);

function isTerminalDelegatedTaskStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function delegatedTaskTerminalStatus(
  status: OrchestrationV2Run["status"],
): OrchestrationV2Subagent["status"] | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "cancelled";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return null;
  }
}

/**
 * Failed worktree setup keeps the queue held so queued messages cannot start in the project checkout.
 * A run that started had its worktree, so ending it later is not a failed setup.
 */
function worktreeSetupPending(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
): boolean {
  return (
    projection.thread.worktreePath === null &&
    projection.runs.some(
      (run) =>
        (run.status === "failed" || run.status === "interrupted") &&
        run.startedAt === null &&
        run.workspacePreparation?.type === "worktree",
    )
  );
}

function nextQueuedRun(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): OrchestrationV2Run | undefined {
  return nextUnheldQueuedRun(projection, (run) => !pullRequestWatchWakeAwaitsRead(projection, run));
}
// Delegated completions, monitor notifications and queued messages that name no model never choose a
// model, so a queued one runs on the thread's current pick rather than the one frozen at queue time.
function followsCurrentConversation(
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        | "createdBy"
        | "creationSource"
        | "notification"
        | "delegatedCompletion"
        | "followsThreadSelection"
      >
    | undefined,
): boolean {
  return (
    message?.delegatedCompletion !== undefined ||
    message?.followsThreadSelection === true ||
    (message?.notification?.source.kind === "monitor" && !isBufferedProviderNotification(message))
  );
}

function queuedRunModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): ModelSelection {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return followsCurrentConversation(message)
    ? projection.thread.modelSelection
    : run.modelSelection;
}

/** The selection the thread will be on once every queued run has started. */
function queueTailModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): ModelSelection {
  return (
    queuedRunsInDeliveryOrder(projection).findLast(
      (run) =>
        !followsCurrentConversation(
          projection.messages.find((message) => message.id === run.userMessageId),
        ),
    )?.modelSelection ?? projection.thread.modelSelection
  );
}

function instanceDisabledForProject(
  settings: Pick<ServerSettingsValue, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId,
  providerInstanceId: ProviderInstanceId,
): boolean {
  const projectOverride =
    settings.projectSettingsOverrides[projectId]?.providerInstances?.[providerInstanceId]?.enabled;
  if (projectOverride !== undefined) return !projectOverride;
  const machineInstance = Object.hasOwn(settings.providerInstances, providerInstanceId)
    ? settings.providerInstances[providerInstanceId]
    : undefined;
  return machineInstance !== undefined && !resolveProviderInstanceEnabled(machineInstance);
}

/**
 * The provider's latest run stopped on its usage limit and nothing ran after it.
 * With `now` (automatic starts), a run on another provider since does not lift
 * a reported reset still in the future; an unknown reset is lifted, as transient 429s are.
 */
function usageLimitHoldsQueue(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "providerSessions">,
  providerInstanceId: ModelSelection["instanceId"],
  now?: DateTime.Utc,
): boolean {
  let latestSession: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
  for (const session of projection.providerSessions) {
    if (
      session.providerInstanceId === providerInstanceId &&
      (latestSession === undefined ||
        DateTime.isGreaterThan(session.updatedAt, latestSession.updatedAt))
    ) {
      latestSession = session;
    }
  }
  const limited = usageLimitBlockedRun(
    projection.runs.filter((run) => run.providerInstanceId === providerInstanceId),
    projection.turnItems,
    latestSession?.lastError ?? null,
  );
  if (limited === null) return false;
  if (latestExecutedRun(projection.runs)?.id === limited.id) return true;
  if (now === undefined) return false;
  const resetAt = latestRootProviderFailure(limited, projection.turnItems)?.resetAt;
  return resetAt != null && Date.parse(resetAt) > DateTime.toEpochMillis(now);
}

function pullRequestSnapshotEndsWatch(
  snapshot: ThreadPullRequestLink["snapshot"],
  watchStartedAt: ThreadPullRequestWatch["startedAt"],
): boolean {
  return (
    snapshot?.state === "merged" ||
    // A restarted watch can see a closed snapshot from before the PR reopened.
    (snapshot?.state === "closed" &&
      DateTime.isGreaterThanOrEqualTo(
        DateTime.makeUnsafe(snapshot.syncedAt),
        DateTime.makeUnsafe(watchStartedAt),
      ))
  );
}

type MonitorPullRequestStamp = NonNullable<
  Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>["pullRequest"]
>;

function monitorPullRequestStamps(
  source: OrchestrationV2Notification["source"] | undefined,
): ReadonlyArray<MonitorPullRequestStamp> {
  if (source?.kind !== "monitor" || source.pullRequest === undefined) return [];
  return [source.pullRequest, ...(source.otherPullRequests ?? [])];
}

function isStalePullRequestWatchStamp(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  stamp: MonitorPullRequestStamp,
): boolean {
  const link = threadPullRequestsOf(projection.thread).find(
    (candidate) =>
      candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, stamp),
  );
  if (link === undefined) return true;
  if (stamp.watchEnded === true) {
    // The final notice outlives its watch, but a replacement watch supersedes it.
    const latestWatch = link.watch ?? link.endedWatch;
    return latestWatch?.startedAt !== stamp.watchStartedAt;
  }
  if (link.watch === undefined) {
    // A watch the server ended with a final notice still owes the wakes it queued before it.
    const endedWithNotice = projection.messages.some((message) =>
      monitorPullRequestStamps(message.notification?.source).some(
        (ending) =>
          ending.watchEnded === true &&
          ending.watchStartedAt === stamp.watchStartedAt &&
          threadPullRequestKeysEqual(ending, stamp),
      ),
    );
    return (
      !endedWithNotice ||
      link.endedWatch?.startedAt !== stamp.watchStartedAt ||
      pullRequestSnapshotEndsWatch(link.snapshot, stamp.watchStartedAt)
    );
  }
  return (
    link.watch.startedAt !== stamp.watchStartedAt ||
    (stamp.headSha !== null && link.watch.headSha !== stamp.headSha) ||
    pullRequestSnapshotEndsWatch(link.snapshot, link.watch.startedAt)
  );
}

/**
 * A push cleared the answer of every watch this wake names, and none has read its new head yet. The
 * wake waits for those reads, which start the queue again; later queued work goes ahead of it. A
 * wake with any current news, such as another pull request's comments, does not wait.
 */
function pullRequestWatchWakeAwaitsRead(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  // Sections already stale are dropped when the wake starts, so only the others decide.
  const stamps = monitorPullRequestStamps(
    projection.messages.find((message) => message.id === run.userMessageId)?.notification?.source,
  ).filter((stamp) => !isStalePullRequestWatchStamp(projection, stamp));
  return (
    stamps.length > 0 &&
    stamps.every(
      (stamp) =>
        // A wake with remarks has no head, since a push does not make its news stale.
        stamp.headSha !== null &&
        stamp.watchEnded !== true &&
        threadPullRequestsOf(projection.thread).some(
          (link) =>
            link.source !== "stack-dismissed" &&
            threadPullRequestKeysEqual(link, stamp) &&
            link.watch?.startedAt === stamp.watchStartedAt &&
            link.watch.checksPending === undefined,
        ),
    )
  );
}

function isStalePullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  const stamps = monitorPullRequestStamps(
    projection.messages.find((message) => message.id === run.userMessageId)?.notification?.source,
  );
  return (
    stamps.length > 0 && stamps.every((stamp) => isStalePullRequestWatchStamp(projection, stamp))
  );
}

/**
 * Whether a wake from `providerThreadId` comes from a provider instance the thread has since
 * handed off to another; only that instance's session can drain it.
 */
function isHandedOffWakeSource(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "providerThreads">,
  providerThreadId: ProviderThreadId | null | undefined,
): boolean {
  if (providerThreadId == null || providerThreadId === projection.thread.activeProviderThreadId) {
    return false;
  }
  const source = projection.providerThreads.find((candidate) => candidate.id === providerThreadId);
  const active = projection.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  return (
    source !== undefined &&
    source.providerInstanceId !==
      (active?.providerInstanceId ?? projection.thread.modelSelection.instanceId)
  );
}

/**
 * Whether a wake from `providerThreadId` would queue behind a hand-off to another instance.
 * With nothing running it starts at once, on the selection it came from.
 */
function queuesBehindHandOff(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerThreads">,
  providerThreadId: ProviderThreadId | undefined,
): boolean {
  const source = projection.providerThreads.find((candidate) => candidate.id === providerThreadId);
  return (
    source !== undefined &&
    projection.runs.some(isActiveRun) &&
    projection.runs.some(
      (run) => run.status === "queued" && run.providerInstanceId !== source.providerInstanceId,
    )
  );
}

/** A buffered wake queued behind a hand-off away from the instance that sent it. */
function isHandedOffProviderWake(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "messages" | "subagents" | "providerThreads"
  >,
  run: OrchestrationV2Run,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return (
    message !== undefined &&
    isBufferedProviderNotification(message) &&
    wakeParentRunId(projection, message) === undefined &&
    isHandedOffWakeSource(projection, run.providerThreadId)
  );
}

/**
 * A queued wake covering several pull requests, rebuilt from the ones still current, or
 * undefined when it needs no change.
 */
function currentPullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): OrchestrationV2ConversationMessage | undefined {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  const stamps = monitorPullRequestStamps(message?.notification?.source);
  if (message === undefined || stamps.length < 2) return undefined;
  const current = stamps.filter((stamp) => !isStalePullRequestWatchStamp(projection, stamp));
  const [first, ...rest] = current;
  if (first === undefined || rest.length === stamps.length - 1) return undefined;
  const sections = current.flatMap(({ section }) => (section === undefined ? [] : [section]));
  if (sections.length !== current.length) return undefined;
  const wake = combinePullRequestWatchWakes(
    sections.map(({ text, outcome, summary }) => ({
      text,
      notification: { source: { kind: "monitor" }, outcome, summary },
    })) as [PullRequestWatchWake, ...Array<PullRequestWatchWake>],
  );
  return {
    ...message,
    text: wake.text,
    notification: {
      ...wake.notification,
      source: {
        kind: "monitor",
        pullRequest: rest.length === 0 ? withoutSection(first) : first,
        ...(rest.length === 0 ? {} : { otherPullRequests: rest }),
      },
    },
  };
}

function withoutSection({ section: _, ...stamp }: MonitorPullRequestStamp) {
  return stamp;
}

function queuedRunCancellationEvents(
  projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> {
  const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
  const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const events: Array<Omit<OrchestrationV2DomainEvent, "id">> = [
    {
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    },
  ];
  if (attempt !== undefined && rootNode !== undefined) {
    events.push({
      type: "run-attempt.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  if (rootNode !== undefined) {
    events.push({
      type: "node.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...rootNode, status: "cancelled", completedAt: now },
    });
  }
  return events;
}

function latestStartedRun(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | undefined {
  return runs
    .filter(
      (run) =>
        run.status !== "queued" &&
        (run.startedAt !== null || delegatedTaskTerminalStatus(run.status) === null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function latestStableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | null {
  return (
    projection.runs
      .filter((run) => run.status === "completed" && run.checkpointId !== null)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null
  );
}

function runForSourcePoint(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "checkpoints">,
  sourcePoint: Extract<
    OrchestrationV2Command,
    { readonly type: "thread.fork" | "thread.merge_back" }
  >["sourcePoint"],
): OrchestrationV2Run | null {
  switch (sourcePoint.type) {
    case "latest_stable":
      return latestStableRun(projection);
    case "run":
      return projection.runs.find((run) => run.id === sourcePoint.runId) ?? null;
    case "checkpoint": {
      const checkpoint = projection.checkpoints.find(
        (candidate) => candidate.id === sourcePoint.checkpointId,
      );
      return checkpoint?.runId === null || checkpoint === undefined
        ? null
        : (projection.runs.find((run) => run.id === checkpoint.runId) ?? null);
    }
  }
}

const DELEGATED_CHILD_RUN_WINDOW = 20;

type DelegatedChildControls = ProjectionRecords<
  "runs" | "messages" | "subagents" | "providerThreads" | "turnItems"
> & {
  /** Set when `runs` holds only what ran since this run, plus older unfinished and task runs. */
  readonly runsFloor?: OrchestrationV2Run | undefined;
};

/**
 * Callers pass the task's latest work run. A cancel also covers it when the run the cancel stopped
 * can never be a result: it ended before starting, or it completed as a monitor acknowledgement.
 */
function cancelCoversRun(
  controls: Pick<DelegatedChildControls, "runs" | "messages">,
  cancelledRunId: RunId | undefined,
  run: OrchestrationV2Run,
): boolean {
  if (cancelledRunId === run.id) return true;
  if (cancelledRunId === undefined) return false;
  const cancelled = controls.runs.find((candidate) => candidate.id === cancelledRunId);
  if (cancelled === undefined || cancelled.completedAt === null) return false;
  const neverResult =
    cancelled.startedAt === null ||
    (cancelled.status === "completed" &&
      monitorUpdateRunIds(controls.messages, [cancelled]).has(cancelled.id));
  return neverResult && runRanAfter(cancelled, run);
}

function ranSince(run: OrchestrationV2Run, floor: OrchestrationV2Run): boolean {
  return run.id === floor.id || runRanAfter(run, floor);
}

/** The walk back to a report is exact when it stops at a run that ran since the floor. */
function reportRunsRead(
  controls: DelegatedChildControls,
  run: OrchestrationV2Run,
  reportRuns: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  const floor = controls.runsFloor;
  if (floor === undefined || run.status !== "completed") return true;
  const oldest = reportRuns.at(-1) ?? run;
  if (!ranSince(oldest, floor)) return false;
  const monitorRuns = monitorUpdateRunIds(controls.messages, controls.runs);
  return controls.runs.some(
    (candidate) =>
      candidate.id !== run.id &&
      candidate.startedAt !== null &&
      candidate.status !== "rolled_back" &&
      !monitorRuns.has(candidate.id) &&
      runRanAfter(oldest, candidate) &&
      ranSince(candidate, floor),
  );
}

function providerThreadForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderThread | undefined {
  return run.providerThreadId === null
    ? undefined
    : projection.providerThreads.find((candidate) => candidate.id === run.providerThreadId);
}

function providerTurnForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderTurn | undefined {
  if (run.activeAttemptId === null) {
    return undefined;
  }
  const latest = latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId);
  if (latest !== undefined) {
    return latest;
  }
  const namedTurnId = projection.attempts.find(
    (candidate) => candidate.id === run.activeAttemptId,
  )?.providerTurnId;
  return namedTurnId === undefined || namedTurnId === null
    ? undefined
    : projection.providerTurns.find((turn) => turn.id === namedTurnId);
}

function contextSourcePointForRun(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "providerTurns" | "attempts"
  >,
  run: OrchestrationV2Run,
): OrchestrationV2ContextSourcePoint {
  const providerThread = providerThreadForRun(projection, run);
  const providerTurn = providerTurnForRun(projection, run);
  return {
    threadId: projection.thread.id,
    runId: run.id,
    ...(run.checkpointId === null ? {} : { checkpointId: run.checkpointId }),
    ...(providerThread?.nativeThreadRef === null || providerThread?.nativeThreadRef === undefined
      ? {}
      : { providerThreadRef: providerThread.nativeThreadRef }),
    ...(providerTurn?.nativeTurnRef === null || providerTurn?.nativeTurnRef === undefined
      ? {}
      : { providerTurnRef: providerTurn.nativeTurnRef }),
  };
}

function pendingForkTransferForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): OrchestrationV2ContextTransfer | undefined {
  return projection.contextTransfers.find(
    (transfer) =>
      transfer.type === "fork" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

/** A fork transfer still pending when a fresh run starts would bring the parent's context back. */
function forkTransferSupersededEvent(
  transfer: OrchestrationV2ContextTransfer,
  runId: RunId,
  providerInstanceId: ProviderInstanceId,
  now: DateTime.Utc,
): Omit<OrchestrationV2DomainEvent, "id"> {
  return {
    type: "context-transfer.updated",
    threadId: transfer.targetThreadId,
    runId,
    providerInstanceId,
    occurredAt: now,
    payload: {
      ...transfer,
      status: "superseded",
      error: "Superseded by a fresh session.",
      updatedAt: now,
    },
  };
}

function pendingMergeBackTransfersForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): ReadonlyArray<OrchestrationV2ContextTransfer> {
  return projection.contextTransfers.filter(
    (transfer) =>
      transfer.type === "merge_back" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

function latestContextTransfer(
  transfers: ReadonlyArray<OrchestrationV2ContextTransfer>,
): OrchestrationV2ContextTransfer | undefined {
  return transfers.reduce<OrchestrationV2ContextTransfer | undefined>((latest, transfer) => {
    if (latest === undefined) {
      return transfer;
    }
    return DateTime.toEpochMillis(transfer.updatedAt) >= DateTime.toEpochMillis(latest.updatedAt)
      ? transfer
      : latest;
  }, undefined);
}

type DyingNativeSubagent = {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "subagents" | "turnItems">;
  readonly subagent: Pick<
    Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>,
    "subagentId" | "origin" | "childThreadId" | "providerInstanceId"
  >;
};

const nativeSubagentRef = (subagent: OrchestrationV2Subagent): DyingNativeSubagent["subagent"] => ({
  subagentId: subagent.id,
  origin: subagent.origin,
  childThreadId: subagent.childThreadId,
  providerInstanceId: subagent.providerInstanceId,
});

const hasRunningDelegatedTasks = (subagents: ReadonlyArray<OrchestrationV2Subagent>) =>
  subagents.some(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      isOrchestrationV2WorkActive(task.status),
  );

const makeOrchestrator = Effect.fn("orchestrationV2.Orchestrator.layer")(function* () {
  const checkpointService = yield* CheckpointServiceV2;
  const commandPolicy = yield* CommandPolicyV2;
  const contextHandoffService = yield* ContextHandoffServiceV2;
  const eventSink = yield* EventSinkV2;
  const commandReceipts = yield* CommandReceiptStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolderStore = yield* TaskFolderStore.TaskFolderStore;
  const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const projectionStore = yield* ProjectionStoreV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const nextTurnItemOrdinal = (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
  ) =>
    projectionStore.getNextTurnItemOrdinal(projection.thread.id).pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
      ),
      Effect.map((next) =>
        (projection.turnItems ?? []).reduce(
          (ordinal, item) => Math.max(ordinal, item.ordinal + 1),
          next,
        ),
      ),
    );

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const providerSessions = yield* ProviderSessionManagerV2;
  const backgroundCompactions = yield* BackgroundCompactions;
  const providerSwitchService = yield* ProviderSwitchServiceV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const poolRouterOption = yield* Effect.serviceOption(ProviderPoolRouter);
  const runtimePolicy = yield* RuntimePolicyV2;
  // Dispatch records the checkpoint root. ProviderTurnStartService discovers the live folders after commit.
  const resolveCheckpointCwd = (thread: OrchestrationV2AppThread, modelSelection: ModelSelection) =>
    runtimePolicy
      .resolve({ thread, modelSelection, includeWorkspace: false })
      .pipe(Effect.map((policy) => policy.cwd));
  const threadForkService = yield* ThreadForkServiceV2;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // Usage snapshots repeat the running turn. Once the queue is empty, only parking
  // another steer under the thread lock can give this attempt something to deliver.
  const checkedSteers = new Map<
    ThreadId,
    NonNullable<OrchestrationV2ProviderTurn["runAttemptId"]>
  >();
  const messageIntake = yield* KeyedLock.make<ThreadId>();
  const nativeImportLocks = yield* KeyedLock.make<ProviderThreadId>();
  // Read once: the policy is fixed for the server's life, and dispatch takes it as an input.
  const { managedPolicy } = serverSettings;
  const runtimeModeCeiling: RuntimeModeCeiling | undefined =
    managedPolicy?.limits?.maxRuntimeMode === undefined
      ? undefined
      : {
          organization: managedPolicy.organization,
          maxRuntimeMode: managedPolicy.limits.maxRuntimeMode,
        };

  /** The driver when this provider runs `/goal` natively, else undefined. */
  const goalDriverFor = Effect.fn("Orchestrator.goalDriverFor")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    providerInstanceId: ProviderInstanceId,
  ) {
    const adapter = yield* providerAdapters.get(providerInstanceId).pipe(mapDispatchError(command));
    const { driver } = adapter;
    if (driver === "opencode" || driver === "antigravity") {
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      return capabilities.turns.supportsNativeGoals === true ? driver : undefined;
    }
    return driver === "codex" || driver === "claudeAgent" ? driver : undefined;
  });

  /** Unsupported goal controls can become new objectives in native providers. */
  const ensureGoalCommandSupported = Effect.fn("Orchestrator.ensureGoalCommandSupported")(
    function* (
      command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
      message: { readonly text: string; readonly attachments: ReadonlyArray<ChatAttachment> },
      providerInstanceId: ProviderInstanceId,
    ) {
      const goalCommand = parseGoalCommand(message);
      if (goalCommand === null || goalCommand.type === "set") return;
      const driver = yield* goalDriverFor(command, providerInstanceId);
      if (driver === "antigravity") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            "Antigravity accepts /goal followed by an objective. Interrupt the running turn, then ask Antigravity to stop the current goal.",
        });
      }
      if (goalCommand.type !== "pause" && goalCommand.type !== "resume") return;
      if (driver !== "claudeAgent") return;
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Claude goals cannot be paused or resumed. Send /goal clear to remove the goal.",
      });
    },
  );

  const mapDispatchError =
    (command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, OrchestratorDispatchError, R> =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

  const mapDelegatedCompletionError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: CommandId.make("command:system:delegated-completion-delivery"),
            commandType: "delegated_task.completion-delivery",
            cause,
          }),
      ),
    );

  const providerSessionIdFor = (input: {
    readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
  }) =>
    input.adapter.getCapabilities().pipe(
      Effect.flatMap((capabilities) =>
        capabilities.sessions.supportsMultipleProviderThreadsPerSession
          ? Effect.succeed(
              idAllocator.derive.providerSession({
                providerInstanceId: input.providerInstanceId,
              }),
            )
          : idAllocator.allocate.providerSession({
              providerInstanceId: input.providerInstanceId,
              threadId: input.threadId,
            }),
      ),
    );

  const makeEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* <Event extends OrchestrationV2DomainEvent>(
      command: OrchestrationV2ServerCommand,
      event: Omit<Event, "id">,
    ) {
      const eventId = yield* mapDispatchError(command)(
        idAllocator.allocate.event({
          threadId: event.threadId,
          commandId: command.commandId,
        }),
      );
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const emit =
    (events: Ref.Ref<Array<OrchestrationV2DomainEvent>>, command: OrchestrationV2ServerCommand) =>
    <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
      Effect.gen(function* () {
        const withId = yield* makeEvent(command, event);
        yield* Ref.update(events, (existing) => [...existing, withId]);
        return withId;
      });

  // Detaching kills background work running inside the provider process.
  // Probe even with an empty roster: Claude's native subagents never reach
  // pendingBackgroundTasks. Sessions shared across threads probe per thread.
  const sessionHasBackgroundWork = Effect.fn("Orchestrator.sessionHasBackgroundWork")(function* (
    detaching: OrchestrationV2ThreadProjection["providerSessions"][number],
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
  ) {
    const session = yield* providerSessions
      .get(detaching.id)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) return false;
    const runtime = session.value;
    const probes =
      !detaching.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
      runtime.hasPendingBackgroundWork !== undefined
        ? [runtime.hasPendingBackgroundWork]
        : providerThreads.flatMap((providerThread) =>
            providerThread.providerSessionId === detaching.id &&
            runtime.hasPendingBackgroundWorkForThread !== undefined
              ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
              : [],
          );
    for (const probe of probes) {
      // A failed probe cannot confirm that the work ended.
      if (yield* probe.pipe(Effect.catchCause(() => Effect.succeed(true)))) return true;
    }
    return false;
  });

  // Runs in every command transaction; avoid reading thousands of finished leaf nodes.
  const readCommandProjection = (
    threadId: ThreadId,
    recent?: ProjectionRecordFilter["recentCommandRuns"],
  ) =>
    projectionStore
      .getThreadRecords(
        threadId,
        [
          "runs",
          "attempts",
          "nodes",
          "subagents",
          "providerSessions",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "messages",
          "turnItems",
          "checkpointScopes",
          "contextTransfers",
        ],
        {
          turnItemTypes: ["user_message", "error"],
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          // Commands here read only undelivered or active tasks; a dispatcher thread keeps
          // thousands of delivered ones, each carrying its full prompt.
          omitSettledSubagents: true,
          // No command reads a settled task's node or its child's provider thread.
          omitSettledSubagentRecords: true,
          // Commands act on pending forks and merge-backs only; consumed ones stay unread.
          contextTransferStatuses: ["pending"],
          ...(recent === undefined ? {} : { recentCommandRuns: recent }),
        },
      )
      .pipe(
        Effect.flatMap((records) =>
          Effect.map(
            holdRunAwaitingCapture(records),
            ({ runs }): OrchestrationV2ThreadProjection => ({
              ...records,
              runs,
              checkpoints: [],
              plans: [],
              contextHandoffs: [],
              visibleTurnItems: [],
              updatedAt: records.thread.updatedAt,
            }),
          ),
        ),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  // Commands decide as if the latest run were still `waiting` until its turn-end capture commits:
  // the capture keeps the thread's effect lane, and steers and queued turns must line up behind it.
  const holdRunAwaitingCapture = Effect.fn("Orchestrator.holdRunAwaitingCapture")(function* <
    P extends { readonly runs: ReadonlyArray<OrchestrationV2Run> },
  >(projection: P, settledRunIds: ReadonlyArray<RunId> = []) {
    const latest = latestStartedRun(projection.runs);
    if (
      latest === undefined ||
      settledRunIds.includes(latest.id) ||
      !(yield* awaitsCheckpointCapture(latest))
    )
      return projection;
    const held: P = {
      ...projection,
      runs: projection.runs.map((run) =>
        run.id === latest.id ? { ...run, status: "waiting" as const, completedAt: null } : run,
      ),
    };
    return held;
  });

  // The held run is only what commands decide on: a write of it keeps the stored turn end.
  const unholdRunUpdates =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
      const unheld: Array<OrchestrationV2DomainEvent> = [];
      for (const event of events) {
        if (
          event.type !== "run.updated" ||
          event.payload.status !== "waiting" ||
          event.payload.completedAt !== null
        ) {
          unheld.push(event);
          continue;
        }
        // Not whether the capture still runs: it can settle between the held read and this write.
        const stored = yield* projectionStore.getRun(event.threadId, event.payload.id);
        unheld.push(
          stored?.status === "completed"
            ? {
                ...event,
                payload: {
                  ...event.payload,
                  status: stored.status,
                  completedAt: stored.completedAt,
                },
              }
            : event,
        );
      }
      return unheld;
    });

  // Command reads omit settled tasks, but a completion notice counts its whole cohort.
  const notificationTasks = (
    threadId: ThreadId,
    message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion">,
    loaded: ReadonlyArray<OrchestrationV2Subagent>,
  ) =>
    message.delegatedCompletion === undefined
      ? Effect.succeed(loaded)
      : projectionStore
          .getThreadRecords(threadId, ["subagents"], {
            subagentRunIds: [message.delegatedCompletion.parentRunId],
          })
          .pipe(
            Effect.map((records) => records.subagents),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          );

  const readProviderSwitchItems = (threadId: ThreadId, runIds: ReadonlyArray<RunId>) =>
    projectionStore
      .getProviderSwitchHistory(threadId, runIds)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const readHandoffItems = (threadId: ThreadId, runIds?: ReadonlyArray<RunId | null>) =>
    projectionStore
      .getThreadRecords(
        threadId,
        ["turnItems"],
        runIds === undefined ? undefined : { turnItemRunIds: runIds },
      )
      .pipe(
        Effect.map((records) => records.turnItems),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );

  const readInheritedItems = (thread: OrchestrationV2AppThread, withScheduledRuns = false) =>
    readInheritedHandoffItems(projectionStore, thread, withScheduledRuns).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
    );

  /** Includes tombstones, which still reserve their id. */
  const findThread = (threadId: ThreadId) =>
    projectionStore
      .findThread(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  /** Side chats live inside their parent, so deleting or archiving the parent takes them too. */
  const liveSideChatIds = Effect.fn("Orchestrator.liveSideChatIds")(
    function* (threadId: ThreadId) {
      const { contextTransfers } = yield* projectionStore
        .getThreadRecords(threadId, ["contextTransfers"])
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed({ contextTransfers: [] }),
          }),
        );
      const sideChatIds: Array<ThreadId> = [];
      for (const transfer of contextTransfers) {
        if (transfer.type !== "fork" || transfer.sourceThreadId !== threadId) continue;
        const child = yield* projectionStore.findThread(transfer.targetThreadId);
        if (child?.lineage.sideChat === true && child.deletedAt === null) {
          sideChatIds.push(child.id);
        }
      }
      return sideChatIds;
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  /**
   * Deleting a thread also takes its side chats and the subagents working for it, nested ones too.
   * Found by lineage, not the parent's subagent records, which a provider can report after the
   * child. Parents come before their children.
   */
  const liveDeletionCascadeIds = Effect.fn("Orchestrator.liveDeletionCascadeIds")(function* (
    threadId: ThreadId,
  ) {
    const sideChatIds = yield* liveSideChatIds(threadId);
    const nested = yield* projectionStore
      .listLiveNestedThreads(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    const visited = new Set([threadId, ...sideChatIds]);
    const queue = [threadId, ...sideChatIds];
    for (let index = 0; index < queue.length; index += 1) {
      for (const child of nested) {
        if (child.parentThreadId !== queue[index] || visited.has(child.threadId)) continue;
        visited.add(child.threadId);
        queue.push(child.threadId);
      }
    }
    return queue.slice(1);
  });

  const getProjectionWithPendingEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      threadId: ThreadId,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      recent?: ProjectionRecordFilter["recentCommandRuns"],
    ) {
      const pending = (yield* Ref.get(events)).filter((event) => event.threadId === threadId);
      const created = pending.find(
        (
          event,
        ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> =>
          event.type === "thread.created",
      );
      // A thread created here has no stored row: create and fork refuse used ids, delegation derives a fresh one.
      let projection: OrchestrationV2ThreadProjection;
      if (created === undefined) {
        projection = yield* readCommandProjection(threadId, recent);
      } else {
        projection = emptyProjection(created);
      }

      for (const event of pending) {
        if (event.type === "thread.created" && projection.thread.id === event.payload.id) {
          projection = { ...projection, thread: event.payload, updatedAt: event.occurredAt };
          continue;
        }
        projection = applyToProjection(projection, event);
      }
      return projection;
    });

  const makeSystemEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* <Event extends OrchestrationV2DomainEvent>(
      event: Omit<Event, "id">,
    ) {
      const eventId = yield* idAllocator.allocate.event({
        threadId: event.threadId,
      });
      return {
        ...event,
        id: eventId,
      } as Event;
    });

  const writeSystemEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
      effects: ReadonlyArray<PendingOrchestrationEffectV2> = [],
      options: { readonly updateDelegatedCompletionOnly?: boolean } = {},
    ) {
      const withIds = yield* Effect.forEach(events, (event) => makeSystemEvent(event));
      yield* eventSink.writeWithEffects({
        events: yield* unholdRunUpdates(withIds),
        effects,
        ...options,
      });
    });

  const completionDeliveryRun = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) => {
    if (delivery == null) return undefined;
    const message = projection.messages.find((candidate) => candidate.id === delivery.messageId);
    return projection.runs.find((candidate) => candidate.id === message?.runId);
  };

  const completionDeliveryMessage = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) =>
    delivery === null || delivery === undefined
      ? undefined
      : projection.messages.find((candidate) => candidate.id === delivery.messageId);

  const isUnobservedAcknowledgement = (
    command: OrchestrationV2ServerCommand,
  ): command is Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "delegated_task.completion-delivery.acknowledge" }
  > & { readonly observedByRunId: null } =>
    command.type === "delegated_task.completion-delivery.acknowledge" &&
    command.observedByRunId === null &&
    command.observedByExecId == null;

  /** Parent run and wake message events that commit a planDelegatedCompletionDelivery result. */
  const delegatedCompletionPlanEvents = (
    threadId: ThreadId,
    plan: {
      readonly parentRun: OrchestrationV2Run | undefined;
      readonly message: OrchestrationV2ThreadProjection["messages"][number] | undefined;
    },
    threadProviderInstanceId: ProviderInstanceId,
    occurredAt: DateTime.Utc,
  ): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> => [
    ...(plan.parentRun === undefined
      ? []
      : [
          {
            type: "run.updated" as const,
            threadId,
            runId: plan.parentRun.id,
            ...(plan.parentRun.rootNodeId === null ? {} : { nodeId: plan.parentRun.rootNodeId }),
            providerInstanceId: plan.parentRun.providerInstanceId,
            occurredAt,
            payload: plan.parentRun,
          },
        ]),
    ...(plan.message === undefined
      ? []
      : [
          {
            type: "message.updated" as const,
            threadId,
            ...(plan.message.runId === null ? {} : { runId: plan.message.runId }),
            ...(plan.message.nodeId === null ? {} : { nodeId: plan.message.nodeId }),
            providerInstanceId: plan.parentRun?.providerInstanceId ?? threadProviderInstanceId,
            occurredAt,
            payload: plan.message,
          },
        ]),
  ];

  /** The parent records `planDelegatedCompletionDelivery` reads for one task: its run, and the queued wake's message, run and tasks. */
  const readDelegatedCompletionPlanRecords =
    /* The delegated task operation that calls this owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, task: OrchestrationV2Subagent) {
      const {
        thread,
        runs: [parentRun],
      } = yield* projectionStore.getThreadRecords(parentThreadId, ["runs"], {
        runIds: task.runId === null ? [] : [task.runId],
      });
      const delivery = parentRun?.delegatedCompletion?.delivery;
      if (delivery == null) return { thread, parentRun, runs: [], messages: [], subagents: [] };
      const { messages } = yield* projectionStore.getThreadRecords(parentThreadId, ["messages"], {
        messageIds: [delivery.messageId],
        messageRoles: ["user"],
      });
      const deliveryRunId = messages[0]?.runId;
      const { runs, subagents } = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["runs", "subagents"],
        {
          runIds: deliveryRunId == null ? [] : [deliveryRunId],
          subagentIds: [...delivery.taskIds, task.id],
        },
      );
      return { thread, parentRun, runs, messages, subagents };
    });

  const offerDelegatedCompletionDelivery =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId, parentRunId: RunId) {
      const controls = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [parentRunId],
      });
      const parentRun = controls.runs[0];
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort?.disposition !== "open" ||
        delivery == null ||
        controls.thread.archivedAt !== null ||
        controls.thread.deletedAt !== null
      )
        return;
      const messages = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [delivery.messageId],
      });
      const message = messages.messages[0];
      if (message !== undefined) {
        if (message.delegatedCompletion === undefined || message.runId === null) return;
        // Accept read steered wakes before offering (even if emptied) so pending siblings advance;
        // a failed accept offers nothing and fails, for its caller to retry.
        if (yield* acceptReadResults(threadId, [message.runId])) return;
        if (delivery.taskIds.length === 0) return;
        const runs = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [message.runId],
        });
        const run = runs.runs[0];
        if (
          run !== undefined &&
          run.userMessageId !== delivery.messageId &&
          (yield* projectionStore.hasRunInterruptRequest(threadId, run.id))
        ) {
          return;
        }
        if (run !== undefined && (yield* awaitsCheckpointCapture(run))) {
          // A steer still pending is requeued by the run-end reaction its capture starts.
          const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["notification"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [run.id],
          });
          const steerItemId = idAllocator.derive.userTurnItem({ messageId: delivery.messageId });
          if (turnItems.some((item) => item.id === steerItemId)) return;
        }
        const turns = yield* projectionStore.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnAttemptIds: run?.activeAttemptId == null ? [] : [run.activeAttemptId],
        });
        if (!isUndeliveredMailboxSteer({ ...messages, ...runs, ...turns }, delivery.messageId))
          return;
      } else if (delivery.taskIds.length === 0) {
        return;
      }
      const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: parentRun.providerThreadId === null ? [] : [parentRun.providerThreadId],
      });
      const providerThread =
        parentRun.providerThreadId === null
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === parentRun.providerThreadId,
            );
      if (providerThread === undefined) {
        return;
      }
      yield* continuationRequests.offer({
        threadId,
        providerThreadId: providerThread.id,
        driver: providerThread.driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: {
          parentRunId,
          generation: delivery.generation,
          messageId: delivery.messageId,
        },
      });
    });

  // One run's failed offer must not hold back its siblings; the first failure still reaches the caller.
  const offerEachDelegatedCompletionDelivery =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId, runIds: Iterable<RunId>) {
      const exits = yield* Effect.forEach(runIds, (runId) =>
        Effect.exit(offerDelegatedCompletionDelivery(threadId, runId)),
      );
      const failure = exits.find(Exit.isFailure);
      if (failure !== undefined) return yield* failure;
    });

  const offerDelegatedCompletionDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId) {
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      yield* offerEachDelegatedCompletionDelivery(
        threadId,
        projection.runs.flatMap((run) =>
          run.delegatedCompletion?.delivery !== undefined &&
          run.delegatedCompletion.delivery !== null
            ? [run.id]
            : [],
        ),
      );
    });

  const offerChildTaskDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, childThreadId: ThreadId) {
      // A task's wake lives on the run that requested it; the parent's other wakes are not this child's.
      const { subagents } = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
        subagentChildThreadIds: [childThreadId],
      });
      const parentRunIds = new Set(
        subagents.flatMap((task) =>
          task.childThreadId === childThreadId && task.runId !== null ? [task.runId] : [],
        ),
      );
      yield* offerEachDelegatedCompletionDelivery(parentThreadId, parentRunIds);
    });

  // One retry per key: a later failure for the same step replaces it, since each attempt reads
  // current state. Attempts are idempotent, so the first runs at once. Defects retry too;
  // only interruption, as at shutdown, ends one early.
  const afterCommitRetries = yield* FiberMap.make<string>();
  const retryAfterCommit = <E>(
    key: string,
    attempt: Effect.Effect<void, E>,
    context: Record<string, unknown>,
  ) =>
    attempt.pipe(
      // A retry outlives the call that started it, so that caller's mode limit does not apply.
      Effect.provideService(DispatchModeLimit, undefined),
      Effect.sandbox,
      Effect.retry({
        schedule: afterCommitRetrySchedule,
        while: (cause) => !Cause.hasInterruptsOnly(cause),
      }),
      Effect.catch((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Gave up retrying work after its commit", { ...context, cause }),
      ),
      FiberMap.run(afterCommitRetries, key),
      Effect.asVoid,
    );

  // A command that committed a result has its receipt, so a failed wake offer is retried here
  // instead of failing it: a caller's retry would replay the receipt without offering.
  const offerDelegatedCompletionDeliveriesAfterCommit = (
    threadId: ThreadId,
    restore: AfterCommitRestore = asIs,
  ) =>
    restore(offerDelegatedCompletionDeliveries(threadId)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Retrying a delegated completion wake", { threadId, cause }).pipe(
          Effect.andThen(
            retryAfterCommit(
              `offer:${threadId}`,
              threadDispatch.withLock(threadId, offerDelegatedCompletionDeliveries(threadId)),
              { threadId },
            ),
          ),
        ),
      ),
    );

  /** Marks a wake the provider received delivered and reserves the next one for pending siblings. */
  const acceptDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.acceptDelegatedCompletionDelivery",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "messages" | "subagents"
    >;
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly now: DateTime.Utc;
    readonly reopenedFromRunId?: RunId;
    readonly skipNextDelivery?: boolean;
  }) {
    const { projection, now } = input;
    const message = projection.messages.find((row) => row.id === input.messageId);
    const ownership = message?.delegatedCompletion;
    const parentRun = projection.runs.find((run) => run.id === ownership?.parentRunId);
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      cohort.disposition !== "open" ||
      delivery == null ||
      delivery.messageId !== input.messageId ||
      delivery.generation !== ownership?.generation
    ) {
      return undefined;
    }
    const threadId = projection.thread.id;
    const parentIsLive = hasLiveRun({ runs: [parentRun] });
    const pendingTaskIds =
      input.skipNextDelivery !== true &&
      projection.thread.archivedAt === null &&
      projection.thread.deletedAt === null
        ? projection.subagents
            .filter(
              (task) =>
                task.origin === "app_owned" &&
                task.runId === parentRun.id &&
                task.completionDelivery?.state === "pending" &&
                isTerminalDelegatedTaskStatus(task.status) &&
                (!parentIsLive || task.completionWake === "always"),
            )
            .map((task) => task.id)
        : [];
    const reopenedFromRunId = input.reopenedFromRunId ?? cohort.reopenedFromRunId;
    const nextDelivery =
      pendingTaskIds.length === 0
        ? null
        : {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(projectionStore.getMessageCount(threadId))) +
                  1,
              }),
            ),
            taskIds: pendingTaskIds,
            ...(reopenedFromRunId === undefined ? {} : { reopenedFromRunId }),
          };
    const { reopenedFromRunId: _consumedReopenedFromRunId, ...cohortBase } = cohort;
    const emitEvent = emit(input.events, input.command);
    const acceptedIds = new Set(delivery.taskIds);
    const pendingIds = new Set(pendingTaskIds);
    for (const task of projection.subagents) {
      const state = pendingIds.has(task.id)
        ? "claimed"
        : acceptedIds.has(task.id) && task.completionDelivery?.state === "claimed"
          ? "delivered"
          : undefined;
      if (state === undefined) continue;
      yield* emitEvent({
        type: "subagent.updated",
        threadId,
        runId: parentRun.id,
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: { ...task, completionDelivery: { state, observedByRunId: null }, updatedAt: now },
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId,
      runId: parentRun.id,
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: {
          ...(nextDelivery === null ? cohort : cohortBase),
          nextGeneration: cohort.nextGeneration + (nextDelivery === null ? 0 : 1),
          delivery: nextDelivery,
        },
      },
    });
    return parentRun.id;
  });

  const emitQueuedRunCancellation = Effect.fn("Orchestrator.emitQueuedRunCancellation")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">;
      readonly run: OrchestrationV2Run;
      readonly now: DateTime.Utc;
    }) {
      const emitEvent = emit(input.events, input.command);
      for (const event of queuedRunCancellationEvents(input.projection, input.run, input.now)) {
        yield* emitEvent(event);
      }
    },
  );

  const failQueuedRunStart = Effect.fn("Orchestrator.failQueuedRunStart")(function* (
    threadId: ThreadId,
    cause: unknown,
    queuedRunId?: RunId,
    // The message's own fault, told to the user; the queue behind it goes on.
    refusal?: string,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "nodes", "attempts", "providerThreads", "turnItems", "messages"],
      { turnItemTypes: ["user_message"], messageRoles: ["user"] },
    );
    // A hold placed since the user's start leaves the run to the user.
    const queuedRun =
      queuedRunId === undefined
        ? nextQueuedRun(projection)
        : projection.runs.find(
            (run) => run.id === queuedRunId && run.status === "queued" && run.queueHeld !== true,
          );
    if (queuedRun === undefined) return;
    // A steer that fell back to the queue keeps its user item, hidden while the
    // run is queued. Republish it before the failure so clients whose bounded
    // snapshot omitted it can show the prompt beside the error.
    const retainedUserItems = projection.turnItems.filter(
      (item) => item.type === "user_message" && item.runId === queuedRun.id,
    );
    const now = yield* DateTime.now;
    const rootNode = projection.nodes.find((node) => node.id === queuedRun.rootNodeId);
    const attempt = projection.attempts.find((entry) => entry.id === queuedRun.activeAttemptId);
    const providerThread = projection.providerThreads.find(
      (entry) => entry.id === queuedRun.providerThreadId,
    );
    const handoffUnsupported =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "CommandPolicyCapabilityUnsupportedError";
    const failureCause =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "OrchestratorDispatchError" &&
      "cause" in cause
        ? cause.cause
        : cause;
    const failure = makeProviderFailure({
      cause: failureCause,
      ...(refusal === undefined ? {} : { message: refusal }),
      code: handoffUnsupported ? "context_handoff_unsupported" : "queued_start_failed",
      class: handoffUnsupported || refusal !== undefined ? "validation_error" : "unknown",
    });
    yield* writeSystemEvents([
      ...retainedUserItems.map((item) => ({
        type: "turn-item.updated" as const,
        threadId,
        runId: queuedRun.id,
        ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...item, status: "failed" as const, completedAt: now, updatedAt: now },
      })),
      ...(attempt !== undefined && rootNode !== undefined
        ? [
            {
              type: "run-attempt.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...attempt, status: "failed" as const, completedAt: now },
            },
          ]
        : []),
      ...(rootNode === undefined
        ? []
        : [
            {
              type: "node.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...rootNode, status: "failed" as const, completedAt: now },
            },
          ]),
      ...(rootNode === undefined || providerThread === undefined
        ? []
        : [
            {
              type: "turn-item.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: providerThread.driver,
                  nativeItemId: `queued-start-failure:${queuedRun.id}`,
                }),
                threadId,
                runId: queuedRun.id,
                nodeId: rootNode.id,
                providerThreadId: providerThread.id,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: yield* nextTurnItemOrdinal(projection),
                status: "failed" as const,
                title: "Queued provider could not start",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "error" as const,
                failure,
              },
            },
          ]),
      {
        type: "run.updated",
        threadId,
        runId: queuedRun.id,
        ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, status: "failed", queuePosition: null, completedAt: now },
      },
    ]);
  });

  const isStaleQuestionWake = Effect.fn("Orchestrator.isStaleQuestionWake")(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
    messageId: MessageId,
    notification: OrchestrationV2ThreadProjection["messages"][number]["notification"],
  ) {
    if (notification?.source.kind !== "delegated_task" || notification.outcome !== "updated")
      return false;
    const source = notification.source;
    const threadId = projection.thread.id;
    const task =
      projection.subagents.find((candidate) => source.taskIds.includes(candidate.id)) ??
      // Command projections omit settled tasks whose result was already handed over.
      (yield* projectionStore
        .getThreadRecords(threadId, ["subagents"], { subagentIds: source.taskIds })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))))
        .subagents[0];
    // An unknown task gives no evidence the question is obsolete.
    if (task === undefined) return false;
    const childThreadId = task.childThreadId;
    if (["completed", "failed", "cancelled", "interrupted"].includes(task.status)) return true;
    // The linked task's follower withdraws its wake when the request closes there.
    if (childThreadId === null) return task.remoteChild === undefined;
    const child = yield* projectionStore
      .getThreadRecords(childThreadId, ["runtimeRequests"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      );
    return !child.runtimeRequests.some(
      (request) =>
        request.kind === "user_input" &&
        request.status === "pending" &&
        messageId === delegatedTaskQuestionMessageId(threadId, request.id),
    );
  });

  const cancelStaleQuestionWakes = Effect.fn("Orchestrator.cancelStaleQuestionWakes")(function* (
    projection: OrchestrationV2ThreadProjection,
  ) {
    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    for (const run of projection.runs) {
      if (run.status !== "queued") continue;
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      if (
        message === undefined ||
        !(yield* isStaleQuestionWake(projection, message.id, message.notification).pipe(
          // A child thread read must not fail the parent's unrelated next queued run.
          Effect.catchTags({
            OrchestratorProjectionError: (cause) =>
              Effect.logWarning("Failed to check a queued task question wake", {
                runId: run.id,
                cause,
              }).pipe(Effect.as(false)),
          }),
        ))
      )
        continue;
      yield* emitQueuedRunCancellation({
        command: {
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:system:stale-question:${run.id}`),
          threadId: projection.thread.id,
          runId: run.id,
        },
        events,
        projection,
        run,
        now: yield* DateTime.now,
      });
    }
    const cancellations = yield* Ref.get(events);
    if (cancellations.length === 0) return false;
    yield* writeSystemEvents(cancellations);
    return true;
  });

  interface QueueStartOptions {
    readonly failedRunId?: RunId;
    readonly endedRunId?: RunId;
    readonly queuedRunId?: RunId;
    /** Treat the latest executed run as the one that just ended, as its run-end handler would. */
    readonly latestRunEnded?: boolean;
    readonly userStarted?: boolean;
  }
  // A held steer at the head of the queue puts a start off, never cancels it: the release of
  // that steer repeats the start, so a Resume that lands before the release still starts the queue.
  const queueStartsAwaitingSteer = new Map<
    ThreadId,
    { readonly runId: RunId; readonly options: QueueStartOptions | undefined }
  >();

  // A user's start that lands while the latest run awaits its turn-end capture is put off, not
  // dropped: the start that run's capture repeats takes the user's pick and limit override.
  const queueStartsAwaitingCapture = new Map<
    ThreadId,
    { readonly runId: RunId; readonly options: QueueStartOptions }
  >();

  /** Undefined when nothing may start now. */
  const planQueueStart = Effect.fn("Orchestrator.planQueueStart")(function* (
    threadId: ThreadId,
    requested: QueueStartOptions | undefined,
  ) {
    const awaited = queueStartsAwaitingCapture.get(threadId);
    if (!(yield* projectionStore.canStartQueuedRun(threadId))) {
      // The capture landed on a queue that was held, emptied or archived since: the pick is void.
      if (awaited !== undefined && (yield* runAwaitingCapture(threadId)) === undefined) {
        queueStartsAwaitingCapture.delete(threadId);
      }
      return undefined;
    }
    const recentRuns: ProjectionRecordFilter["recentCommandRuns"] = {
      omitOlderCompletedRuns: true,
      keepRunIds: [
        requested?.failedRunId,
        requested?.endedRunId,
        requested?.queuedRunId,
        awaited?.options.queuedRunId,
      ].flatMap((runId) => (runId === undefined ? [] : [runId])),
    };
    const projection = yield* readCommandProjection(threadId, recentRuns);
    if (
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null ||
      // A thread waiting to move, moving or moved starts nothing more here.
      (projection.thread.handoff !== undefined && projection.thread.handoff.state !== "failed")
    ) {
      queueStartsAwaitingCapture.delete(threadId);
      return undefined;
    }
    if (projection.runs.some(isActiveRun)) {
      const ended =
        requested?.userStarted === true ? yield* runAwaitingCapture(threadId) : undefined;
      if (ended !== undefined) {
        queueStartsAwaitingCapture.set(threadId, {
          runId: ended.id,
          options: {
            userStarted: true,
            ...(requested?.queuedRunId === undefined ? {} : { queuedRunId: requested.queuedRunId }),
          },
        });
      }
      return undefined;
    }
    queueStartsAwaitingCapture.delete(threadId);
    const pickedRunId = awaited?.options.queuedRunId;
    const options =
      awaited === undefined ||
      requested?.userStarted === true ||
      latestStartedRun(projection.runs)?.id !== awaited.runId ||
      (pickedRunId !== undefined &&
        !projection.runs.some(
          (run) => run.id === pickedRunId && run.status === "queued" && run.queueHeld !== true,
        ))
        ? requested
        : { ...requested, ...awaited.options };
    return { projection, options, recentRuns };
  });

  const startNextQueuedRunOnce = Effect.fn("Orchestrator.startNextQueuedRun")(function* (
    threadId: ThreadId,
    requested?: QueueStartOptions,
  ) {
    const plan = yield* planQueueStart(threadId, requested).pipe(
      Effect.catch((cause) => {
        const awaited = queueStartsAwaitingCapture.get(threadId);
        queueStartsAwaitingCapture.delete(threadId);
        return failQueuedRunStart(
          threadId,
          cause,
          requested?.userStarted === true ? requested.queuedRunId : awaited?.options.queuedRunId,
        ).pipe(Effect.as(undefined));
      }),
    );
    if (plan === undefined) return;
    const dequeueReservation: { id?: string | undefined; bound: boolean } = { bound: false };
    return yield* startPlannedQueuedRun(
      threadId,
      plan.projection,
      plan.options,
      plan.recentRuns,
      dequeueReservation,
    ).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          !dequeueReservation.bound &&
          dequeueReservation.id !== undefined &&
          Option.isSome(poolRouterOption)
            ? poolRouterOption.value.releaseReservation(dequeueReservation.id).pipe(Effect.ignore)
            : Effect.void,
        ),
      ),
    );
  });

  const startPlannedQueuedRun = Effect.fn("Orchestrator.startPlannedQueuedRun")(
    function* (
      threadId: ThreadId,
      planned: OrchestrationV2ThreadProjection,
      options: QueueStartOptions | undefined,
      recentRuns: ProjectionRecordFilter["recentCommandRuns"],
      dequeueReservation: { id?: string | undefined; bound: boolean },
    ) {
      let projection = planned;
      if (yield* cancelStaleQuestionWakes(projection)) {
        projection = yield* readCommandProjection(threadId, recentRuns);
      }
      // A retry of the user's start must not override a hold placed since.
      let storedQueuedRun =
        options?.queuedRunId === undefined
          ? nextQueuedRun(projection)
          : projection.runs.find(
              (run) =>
                run.id === options.queuedRunId && run.status === "queued" && run.queueHeld !== true,
            );
      while (
        storedQueuedRun !== undefined &&
        (isStalePullRequestWatchWake(projection, storedQueuedRun) ||
          isHandedOffProviderWake(projection, storedQueuedRun))
      ) {
        yield* writeSystemEvents(
          queuedRunCancellationEvents(projection, storedQueuedRun, yield* DateTime.now),
        );
        projection = yield* readCommandProjection(threadId, recentRuns);
        storedQueuedRun = nextQueuedRun(projection);
      }
      // A wake that outlived some of its pull requests tells only the current ones.
      const currentWake =
        storedQueuedRun === undefined
          ? undefined
          : currentPullRequestWatchWake(projection, storedQueuedRun);
      if (storedQueuedRun !== undefined && currentWake !== undefined) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents([
          {
            type: "message.updated",
            threadId,
            runId: storedQueuedRun.id,
            ...(storedQueuedRun.rootNodeId === null ? {} : { nodeId: storedQueuedRun.rootNodeId }),
            providerInstanceId: storedQueuedRun.providerInstanceId,
            occurredAt: now,
            payload: { ...currentWake, updatedAt: now },
          },
        ]);
        const runId = storedQueuedRun.id;
        projection = yield* readCommandProjection(threadId, recentRuns);
        storedQueuedRun = projection.runs.find((run) => run.id === runId);
      }
      if (storedQueuedRun === undefined) {
        const waiting =
          options?.queuedRunId === undefined
            ? queuedRunsInDeliveryOrder(projection).find((run) => run.queueHeld !== true)
            : undefined;
        if (waiting !== undefined) {
          queueStartsAwaitingSteer.set(threadId, { runId: waiting.id, options });
        }
        return;
      }
      const queuedMessage = projection.messages.find(
        (candidate) => candidate.id === storedQueuedRun.userMessageId,
      );
      let modelSelection = queuedRunModelSelection(projection, storedQueuedRun);
      // Pre-flight route queued Auto runs at dequeue time (fixes D8: never strand a queued run on
      // an exhausted account or miss a recovered Burn First member).
      if (
        projection.thread.accountRouting?.mode === "auto" &&
        Option.isSome(poolRouterOption) &&
        (queuedMessage === undefined || !isNativeMaintenanceCommand(queuedMessage))
      ) {
        const activeRunsByInstance = yield* projectionStore
          .countActiveRunsByProviderInstance()
          .pipe(Effect.orElseSucceed(() => undefined));
        const cacheSignals = threadPromptCacheSignals(projection);
        const routedQueued = yield* poolRouterOption.value
          .selectForNextTurn({
            threadId,
            modelSelection,
            accountRouting: projection.thread.accountRouting,
            projectId: projection.thread.projectId,
            activeRunsByInstance,
            ...cacheSignals,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (routedQueued !== null) {
          dequeueReservation.id = routedQueued.reservationId;
          if (routedQueued.switched) {
            modelSelection = routedQueued.modelSelection;
          }
        }
      }
      const queuedRun = {
        ...storedQueuedRun,
        modelSelection,
        providerInstanceId: modelSelection.instanceId,
      };
      // A limited provider would fail and consume every waiting message.
      if (
        usageLimitHoldsQueue(
          projection,
          queuedRun.providerInstanceId,
          options?.userStarted === true ? undefined : yield* DateTime.now,
        )
      ) {
        return;
      }
      // Waits without a hold: lowering the thread's mode starts the queue again.
      if (isRuntimeModeAbove(projection.thread.runtimeMode, runtimeModeCeiling?.maxRuntimeMode)) {
        return;
      }
      // Failed worktree creation would run queued work in the project checkout; wait for the user.
      const failedRun = latestExecutedRun(projection.runs);
      const endedRunId = options?.latestRunEnded === true ? failedRun?.id : options?.endedRunId;
      const failedRunId =
        options?.latestRunEnded === true && failedRun?.status === "failed"
          ? failedRun.id
          : options?.failedRunId;
      const failureClass =
        failedRun && failedRunId !== undefined && failedRun.id === failedRunId
          ? latestRootProviderFailure(failedRun, projection.turnItems)?.class
          : undefined;
      const worktreeMissing =
        endedRunId !== undefined &&
        failedRun?.id === endedRunId &&
        failedRun.startedAt === null &&
        failedRun.workspacePreparation?.type === "worktree" &&
        projection.thread.worktreePath === null;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
      const instanceDisabled = instanceDisabledForProject(
        settings,
        projection.thread.projectId,
        queuedRun.providerInstanceId,
      );
      const providerFailed =
        failureClass !== undefined &&
        failureClass !== "validation_error" &&
        failedRun?.providerInstanceId === queuedRun.providerInstanceId;
      if (worktreeMissing || instanceDisabled || providerFailed) {
        // A buffered wake prompts nothing: it replays output the CLI already produced.
        const wakes =
          worktreeMissing || instanceDisabled
            ? []
            : queuedRunsInDeliveryOrder(projection).filter((run) => {
                const message = projection.messages.find(
                  (candidate) => candidate.id === run.userMessageId,
                );
                return (
                  run.queueHeld !== true &&
                  message !== undefined &&
                  isBufferedProviderNotification(message)
                );
              });
        const now = yield* DateTime.now;
        yield* writeSystemEvents(
          projection.runs
            .filter((run) => run.status === "queued" && !wakes.some((wake) => wake.id === run.id))
            .map((run) => ({
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, queueHeld: true },
            })),
        );
        return wakes.length > 0;
      }
      // Move queued ordinals after runs that started while they waited to preserve transcript and checkpoint order.
      // Started runs have prompts; cancelled queued messages do not.
      const newerRunIds = projection.runs
        .filter((run) => run.status !== "queued" && run.ordinal > queuedRun.ordinal)
        .map((run) => run.id);
      const startedAhead =
        newerRunIds.length > 0 &&
        (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message", "notification"],
          turnItemRunIds: newerRunIds,
        })).turnItems.length > 0;
      const ordinal = startedAhead ? nextRunOrdinal(projection) : queuedRun.ordinal;
      const commandId = CommandId.make(`command:system:start-queued:${queuedRun.id}`);
      const rootNodeId = queuedRun.rootNodeId;
      const attemptId = queuedRun.activeAttemptId;
      const providerThreadId = queuedRun.providerThreadId;
      if (rootNodeId === null || attemptId === null || providerThreadId === null) {
        return yield* new OrchestratorDispatchError({
          commandId,
          commandType: "message.dispatch",
          cause: `Queued run ${queuedRun.id} is missing execution identity.`,
        });
      }

      const rootNode = projection.nodes.find((candidate) => candidate.id === rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === attemptId);
      const legacyQueuedTurnItem = projection.turnItems.find(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
          candidate.type === "user_message" &&
          candidate.runId === queuedRun.id &&
          candidate.messageId === queuedRun.userMessageId,
      );
      const storedProviderThread = projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      const storedCheckpointScope = projection.checkpointScopes.find(
        (scope) => scope.id === rootNode?.checkpointScopeId,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        queuedMessage === undefined ||
        storedProviderThread === undefined ||
        (rootNode.checkpointScopeId !== null && storedCheckpointScope === undefined)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId,
          commandType: "message.dispatch",
          cause: `Queued run ${queuedRun.id} is missing projection state.`,
        });
      }
      // A late-bound /goal control must suit the thread's current pick, or it fails alone.
      const goalRefusal = yield* ensureGoalCommandSupported(
        { commandId, type: "message.dispatch" },
        queuedMessage,
        queuedRun.providerInstanceId,
      ).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error)),
      );
      if (goalRefusal !== undefined) {
        return yield* failQueuedRunStart(
          threadId,
          goalRefusal,
          queuedRun.id,
          typeof goalRefusal.cause === "string" ? goalRefusal.cause : undefined,
        );
      }

      const now = yield* DateTime.now;
      const targetAdapter = yield* providerAdapters.get(queuedRun.providerInstanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId,
              commandType: "message.dispatch",
              cause,
            }),
        ),
      );
      const followsCurrent = followsCurrentConversation(queuedMessage);
      const freshContext = queuedRun.freshContext === true;
      // A scheduled fresh run is a side conversation, so it must not drop the fork's context.
      const supersededForkTransfer =
        freshContext && queuedMessage.scheduledTaskId === undefined
          ? pendingForkTransferForThread(projection)
          : undefined;
      const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
      const activeProviderThread = dispatchProviderThread(
        projection,
        queuedMessage,
        freshContext,
        contextBoundary,
      );
      // A delegated task's completion keeps a scheduled fresh session on threads of its own.
      const targetContinuationKey =
        providerAdapters.getMetadata !== undefined
          ? yield* providerAdapters.getMetadata(queuedRun.providerInstanceId).pipe(
              Effect.map((meta) => meta.continuationKey),
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
      const queuedContinuationKeyChanged =
        !freshContext &&
        activeProviderThread !== undefined &&
        activeProviderThread.providerInstanceId === queuedRun.providerInstanceId &&
        activeProviderThread.continuationKey !== undefined &&
        targetContinuationKey !== undefined &&
        activeProviderThread.continuationKey !== targetContinuationKey;
      const sessionStart = wokenSessionStart(projection, queuedMessage, activeProviderThread);
      const targetProviderThread = queuedRunTargetProviderThread({
        projection,
        providerInstanceId: queuedRun.providerInstanceId,
        followsCurrent,
        freshContext,
        contextBoundary,
        activeProviderThread,
        sessionStart,
        storedProviderThread,
        continuationKey: targetContinuationKey,
      });
      const queuedProviderThread: OrchestrationV2ProviderThread = targetProviderThread ?? {
        id: idAllocator.derive.providerThread({
          driver: targetAdapter.driver,
          // The queue reserved `pending:<run>` for this run; another run may have taken it. An edit
          // that moved the run to another instance of the same driver must not replace that row.
          nativeThreadId: freshContext
            ? `pending:${queuedRun.id}:fresh`
            : storedProviderThread.providerInstanceId === queuedRun.providerInstanceId
              ? `pending:${queuedRun.id}`
              : `pending:${queuedRun.id}:${queuedRun.providerInstanceId}`,
        }),
        driver: targetAdapter.driver,
        providerInstanceId: queuedRun.providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        ...(targetContinuationKey === undefined ? {} : { continuationKey: targetContinuationKey }),
        createdAt: now,
        updatedAt: now,
      };
      const selectionChanged = !modelSelectionsEqual(
        projection.thread.modelSelection,
        queuedRun.modelSelection,
      );
      const activeProviderDiffers =
        activeProviderThread !== undefined &&
        activeProviderThread.providerInstanceId !== queuedRun.providerInstanceId;
      // The picker may already have moved ahead of the native conversation.
      const switchFromActiveProvider =
        activeProviderThread !== undefined &&
        (queuedContinuationKeyChanged || (followsCurrent && activeProviderDiffers));
      // Another provider is handed what ran since it last saw the thread, so a provider switch
      // reads the whole history before planning the handoff.
      if (
        activeProviderDiffers ||
        queuedContinuationKeyChanged ||
        (selectionChanged &&
          projection.thread.modelSelection.instanceId !== queuedRun.providerInstanceId)
      ) {
        projection = yield* readCommandProjection(threadId);
      }
      const switchPlan =
        selectionChanged || switchFromActiveProvider
          ? yield* providerSwitchService
              .plan({
                projection: switchFromActiveProvider
                  ? {
                      ...projection,
                      thread: {
                        ...projection.thread,
                        modelSelection: {
                          ...projection.thread.modelSelection,
                          instanceId: activeProviderThread.providerInstanceId,
                        },
                      },
                    }
                  : projection,
                targetModelSelection: queuedRun.modelSelection,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              )
          : null;
      const releasableSessions = uniqueSessions([
        ...projection.providerSessions.filter(
          (session) =>
            switchPlan?.releaseProviderSessionIds.includes(session.id) &&
            session.status !== "stopped" &&
            session.status !== "error",
        ),
        ...(freshContext ? sessionsReleasedByFreshContext(projection, activeProviderThread) : []),
      ]);
      // A busy session left behind by a user's fresh run would wake on its background work and
      // take turns outside the new conversation, so it ends; its release reports that work.
      const endsBusySessions = freshContext && queuedMessage.scheduledTaskId === undefined;
      const busySessionIds = new Set<ProviderSessionId>();
      for (const session of endsBusySessions ? [] : releasableSessions) {
        if (yield* sessionHasBackgroundWork(session, projection.providerThreads)) {
          busySessionIds.add(session.id);
        }
      }
      // Nobody waits on a queued start to refuse it. A handoff runs in its own session, so a
      // busy one stays up; a restart resumes the busy session's native thread, so wait instead.
      // A fresh run resumes nothing, so it never waits.
      if (
        busySessionIds.size > 0 &&
        !freshContext &&
        switchPlan?.transition.type === "restart_and_resume"
      ) {
        yield* Effect.logInfo(
          "Holding the queue: the replaced provider session still runs background work",
          { threadId, runId: queuedRun.id, providerSessionIds: Array.from(busySessionIds) },
        );
        yield* writeSystemEvents(
          projection.runs
            .filter((run) => run.status === "queued")
            .map((run) => ({
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, queueHeld: true },
            })),
        );
        return;
      }
      const sessionsToDetach = releasableSessions.filter(
        (session) => !busySessionIds.has(session.id),
      );
      const canResumeAcrossInstances =
        !freshContext &&
        switchPlan?.instanceChanged === true &&
        switchPlan.transition.type === "restart_and_resume" &&
        activeProviderThread !== undefined &&
        activeProviderThread.nativeThreadRef !== null;
      const deliveryProviderThread = canResumeAcrossInstances
        ? {
            ...queuedProviderThread,
            status: activeProviderThread.status,
            nativeThreadRef: activeProviderThread.nativeThreadRef,
            nativeConversationHeadRef: activeProviderThread.nativeConversationHeadRef,
            nativeMetadata: activeProviderThread.nativeMetadata,
          }
        : queuedProviderThread;
      const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId,
              commandType: "message.dispatch",
              cause,
            }),
        ),
      );
      const latestCompletedRun = projection.runs.findLast((run) => run.status === "completed");
      const conversationHandoffRuns =
        freshContext || canResumeAcrossInstances
          ? []
          : handoffRuns(projection, activeProviderThread);
      const latestHandoffRun = conversationHandoffRuns.at(-1);
      const targetLastCompletedRun = lastDeliveredRunForProviderThread(
        projection,
        queuedProviderThread.id,
      );
      const coveredRuns =
        freshContext ||
        canResumeAcrossInstances ||
        latestHandoffRun === undefined ||
        (!queuedContinuationKeyChanged &&
          latestHandoffRun.providerInstanceId === queuedRun.providerInstanceId)
          ? []
          : conversationHandoffRuns.filter(
              (run) =>
                run.ordinal >= (sessionStart ?? contextBoundary) &&
                run.ordinal > (targetLastCompletedRun?.ordinal ?? 0) &&
                run.ordinal <= latestHandoffRun.ordinal,
            );
      const needsFullContext = deliveryProviderThread.nativeThreadRef === null;
      // The thread's imported and inherited history belongs to its main conversation; read lazily only when needed.
      const readLegacyImportItems = () =>
        projection.thread.historyOrigin === "v1_import" &&
        contextBoundary === 0 &&
        sessionStart === undefined
          ? readHandoffItems(threadId, [null])
          : Effect.succeed([]);
      const inheritedItems =
        !freshContext &&
        !canResumeAcrossInstances &&
        needsFullContext &&
        contextBoundary === 0 &&
        sessionStart === undefined &&
        (coveredRuns.length > 0 ||
          ((activeProviderDiffers || queuedContinuationKeyChanged) &&
            pendingForkTransferForThread(projection) === undefined))
          ? (yield* readInheritedItems(projection.thread)).items
          : [];
      const hasHandoffHistory = coveredRuns.length > 0 || inheritedItems.length > 0;
      const fromProviderInstanceId =
        coveredRuns.length > 0
          ? latestHandoffRun?.providerInstanceId
          : activeProviderThread?.providerInstanceId;
      const handoffStrategy = needsFullContext
        ? ("full_thread_summary" as const)
        : ("delta_since_target_last_seen" as const);
      const transferId =
        !hasHandoffHistory || fromProviderInstanceId === undefined
          ? null
          : yield* idAllocator.allocate
              .contextTransfer({
                sourceThreadId: threadId,
                targetThreadId: threadId,
                type: "provider_handoff",
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              );
      if (transferId !== null) {
        yield* commandPolicy.ensureContextHandoff({
          commandId,
          threadId,
          providerInstanceId: queuedRun.providerInstanceId,
          capabilities: targetCapabilities,
          strategy: needsFullContext ? "full_thread_summary" : "delta_context",
        });
      }
      const handoff =
        transferId === null || fromProviderInstanceId === undefined
          ? null
          : yield* contextHandoffService
              .prepareProviderHandoff({
                threadId,
                targetRunId: queuedRun.id,
                transferId,
                fromProviderThreadIds:
                  coveredRuns.length > 0
                    ? Array.from(
                        new Set(
                          coveredRuns.flatMap((run) =>
                            run.providerThreadId === null ? [] : [run.providerThreadId],
                          ),
                        ),
                      )
                    : activeProviderThread === undefined
                      ? []
                      : [activeProviderThread.id],
                toProviderThreadId: queuedProviderThread.id,
                fromProviderInstanceId,
                toProviderInstanceId: queuedRun.providerInstanceId,
                coveredRunOrdinals:
                  coveredRuns.length > 0
                    ? {
                        from: coveredRuns[0]!.ordinal,
                        to: coveredRuns.at(-1)!.ordinal,
                      }
                    : { from: 1, to: 1 },
                runs: projection.runs,
                strategy: handoffStrategy,
                items: [
                  ...inheritedItems,
                  ...(needsFullContext && latestCompletedRun !== undefined
                    ? yield* readLegacyImportItems()
                    : []),
                  ...(coveredRuns.length === 0
                    ? []
                    : yield* readProviderSwitchItems(
                        threadId,
                        coveredRuns.map((run) => run.id),
                      )),
                ],
                createdAt: now,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              );
      const importSource = legacyImportSource(projection, queuedProviderThread.id);
      const legacyImportRecoveryItems =
        latestCompletedRun === undefined && needsFullContext ? yield* readLegacyImportItems() : [];
      const legacyImportRecoveryHandoff =
        legacyImportRecoveryItems.length > 0
          ? yield* contextHandoffService
              .prepareLegacyImport({
                threadId,
                targetRunId: queuedRun.id,
                fromProviderThreadIds: importSource.providerThreadIds,
                toProviderThreadId: queuedProviderThread.id,
                toProviderInstanceId: queuedRun.providerInstanceId,
                items: legacyImportRecoveryItems,
                createdAt: now,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId,
                      commandType: "message.dispatch",
                      cause,
                    }),
                ),
              )
          : null;
      const activeHandoff = handoff ?? legacyImportRecoveryHandoff;
      const mapQueuedStartError = Effect.mapError(
        (cause: unknown) =>
          new OrchestratorDispatchError({
            commandId,
            commandType: "message.dispatch",
            cause,
          }),
      );
      const executionCwd =
        storedCheckpointScope !== undefined &&
        storedCheckpointScope.cwd === projection.thread.worktreePath
          ? storedCheckpointScope.cwd
          : yield* resolveCheckpointCwd(projection.thread, queuedRun.modelSelection).pipe(
              Effect.map((cwd) => cwd ?? projection.thread.worktreePath ?? process.cwd()),
              mapQueuedStartError,
            );
      // The thread may have moved between worktree and checkout while this message waited.
      const reusableCheckpointScope =
        storedCheckpointScope?.cwd === executionCwd ? storedCheckpointScope : undefined;
      const checkpointScope =
        reusableCheckpointScope ??
        (yield* checkpointService
          .prepareRootRunScope({
            threadId,
            runId: queuedRun.id,
            rootNodeId: rootNode.id,
            providerThreadId: queuedProviderThread.id,
            cwd: executionCwd,
            createdAt: now,
          })
          .pipe(mapQueuedStartError));
      const providerSessionId =
        (!canResumeAcrossInstances &&
        queuedProviderThread.providerSessionId !== null &&
        !switchPlan?.releaseProviderSessionIds.includes(queuedProviderThread.providerSessionId)
          ? queuedProviderThread.providerSessionId
          : null) ??
        (yield* providerAdapters.get(queuedRun.providerInstanceId).pipe(
          Effect.flatMap((adapter) =>
            providerSessionIdFor({
              adapter,
              providerInstanceId: queuedRun.providerInstanceId,
              threadId,
            }),
          ),
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId,
                commandType: "message.dispatch",
                cause,
              }),
          ),
        ));
      const providerThread: OrchestrationV2ProviderThread = {
        ...deliveryProviderThread,
        providerSessionId,
        status: deliveryProviderThread.status === "error" ? "error" : "not_loaded",
        firstRunOrdinal: queuedProviderThread.firstRunOrdinal ?? sessionStart ?? ordinal,
        lastRunOrdinal: ordinal,
        handoffIds: appendContextHandoffId(
          appendContextHandoffId(queuedProviderThread.handoffIds, handoff?.id ?? null),
          legacyImportRecoveryHandoff?.id ?? null,
        ),
        updatedAt: now,
      };
      // Resume can clear the hold before the stopped run ends; its Stop marker still makes the drain explicit.
      const queueDelivery =
        endedRunId === undefined ||
        queuedRun.queueHeld === true ||
        (yield* projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["run_interrupt_request"],
            turnItemStatuses: ["completed"],
            turnItemRunIds: [endedRunId],
          })
          .pipe(
            Effect.map(({ turnItems }) => turnItems.length > 0),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          ))
          ? "explicit-queue"
          : "automatic-queue";
      const startingRun: OrchestrationV2Run = {
        ...queuedRun,
        providerThreadId: queuedProviderThread.id,
        ordinal,
        status: "starting",
        queuePosition: null,
        startedAt: null,
        contextHandoffId: activeHandoff?.id ?? null,
        ...wakeWorkStartedAt(
          projection,
          {
            createdBy: queuedMessage.createdBy,
            creationSource: queuedMessage.creationSource,
            senderThreadId: queuedMessage.senderThreadId,
            notification: queuedMessage.notification,
            delegatedCompletion: queuedMessage.delegatedCompletion,
            restartContinuationOfRunId: queuedRun.restartContinuationOfRunId,
          },
          queueDelivery,
        ),
      };
      const userTurnItem: OrchestrationV2TurnItem = {
        ...(legacyQueuedTurnItem ?? {
          id: idAllocator.derive.userTurnItem({ messageId: queuedMessage.id }),
          threadId,
          runId: queuedRun.id,
          nodeId: rootNodeId,
          providerThreadId: queuedProviderThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal * 100,
          status: "completed",
          title: null,
          type: "user_message",
          messageId: queuedMessage.id,
          text: queuedMessage.text,
          attachments: queuedMessage.attachments,
          ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
          createdBy: queuedMessage.createdBy,
          creationSource: queuedMessage.creationSource,
          ...(queuedMessage.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: queuedMessage.scheduledTaskId }),
          ...(queuedMessage.senderThreadId === undefined
            ? {}
            : { senderThreadId: queuedMessage.senderThreadId }),
          ...(queuedMessage.linkedSender === undefined
            ? {}
            : { linkedSender: queuedMessage.linkedSender }),
          ...(queuedMessage.idleCompaction === undefined
            ? {}
            : { idleCompaction: queuedMessage.idleCompaction }),
        }),
        ...(freshContext ? { freshContext: true } : {}),
        providerThreadId: queuedProviderThread.id,
        inputIntent: "queued_turn",
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        ...(activeHandoff === null ? modelSwitchSince(projection, queuedRun.modelSelection) : {}),
      };
      const queuedHandoffEndpoints =
        handoff === null
          ? {
              fromProviderInstanceIds: importSource.instanceIds,
              fromModelSelections: importSource.modelSelections,
            }
          : handoffSourceEndpoints(coveredRuns, queuedRun.providerInstanceId);
      const handoffTurnItem: OrchestrationV2TurnItem | null =
        activeHandoff === null
          ? null
          : buildHandoffTurnItem({
              id: idAllocator.derive.runSignalTurnItem({
                runId: queuedRun.id,
                signal: `context-handoff:${activeHandoff.id}`,
              }),
              threadId,
              runId: queuedRun.id,
              nodeId: rootNodeId,
              providerThreadId: queuedProviderThread.id,
              ordinal: ordinal * 100 - 1,
              title: handoff === null ? "Imported context" : "Provider handoff",
              now,
              handoff: activeHandoff,
              fromProviderInstanceIds:
                queuedHandoffEndpoints.fromProviderInstanceIds.length > 0
                  ? queuedHandoffEndpoints.fromProviderInstanceIds
                  : handoff !== null && fromProviderInstanceId !== undefined
                    ? [fromProviderInstanceId]
                    : [],
              toProviderInstanceId: queuedRun.providerInstanceId,
              fromModelSelections: queuedHandoffEndpoints.fromModelSelections,
              toModel: queuedRun.modelSelection.model,
            });
      const executionIdentityEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> =
        reusableCheckpointScope === undefined ||
        storedProviderThread.id !== queuedProviderThread.id ||
        attempt.providerInstanceId !== queuedRun.providerInstanceId
          ? [
              {
                type: "checkpoint-scope.created",
                threadId,
                runId: queuedRun.id,
                nodeId: rootNodeId,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: { ...checkpointScope, providerThreadId: queuedProviderThread.id },
              },
              {
                type: "node.updated",
                threadId,
                runId: queuedRun.id,
                nodeId: rootNodeId,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...rootNode,
                  providerThreadId: queuedProviderThread.id,
                  checkpointScopeId: checkpointScope.id,
                },
              },
              {
                type: "run-attempt.updated",
                threadId,
                runId: queuedRun.id,
                nodeId: rootNodeId,
                providerInstanceId: queuedRun.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...attempt,
                  providerInstanceId: queuedRun.providerInstanceId,
                  providerThreadId: queuedProviderThread.id,
                },
              },
            ]
          : [];
      const detachReason = freshContext
        ? FRESH_CONTEXT_DETACH_REASON
        : "Provider or model selection changed.";
      // Preserve Auto routing on dequeued runs so pool-routed instance moves never silently pin (fixes D8).
      const nextQueuedAccountRouting = resolveNextAccountRouting(
        projection.thread.accountRouting,
        projection.thread.accountRouting?.mode === "auto"
          ? projection.thread.accountRouting
          : undefined,
        projection.thread.providerInstanceId,
        queuedRun.providerInstanceId,
      );
      yield* writeSystemEvents(
        [
          ...(selectionChanged
            ? [
                {
                  type:
                    queuedRun.providerInstanceId === projection.thread.providerInstanceId
                      ? ("thread.model-selection-updated" as const)
                      : ("thread.provider-switched" as const),
                  threadId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...projection.thread,
                    providerInstanceId: queuedRun.providerInstanceId,
                    modelSelection: queuedRun.modelSelection,
                    ...(nextQueuedAccountRouting === undefined
                      ? {}
                      : { accountRouting: nextQueuedAccountRouting }),
                    updatedAt: now,
                  },
                },
              ]
            : []),
          ...(handoff === null || transferId === null || fromProviderInstanceId === undefined
            ? []
            : [
                {
                  type: "context-transfer.created" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    id: transferId,
                    type: "provider_handoff" as const,
                    sourceThreadId: threadId,
                    targetThreadId: threadId,
                    sourcePoint:
                      coveredRuns.length > 0 && latestHandoffRun !== undefined
                        ? contextSourcePointForRun(projection, latestHandoffRun)
                        : { threadId },
                    basePoint:
                      needsFullContext || targetLastCompletedRun === undefined
                        ? null
                        : contextSourcePointForRun(projection, targetLastCompletedRun),
                    sourceProviderInstanceId: fromProviderInstanceId,
                    targetProviderInstanceId: queuedRun.providerInstanceId,
                    targetRunId: queuedRun.id,
                    status: "consumed" as const,
                    resolution: {
                      strategy: needsFullContext
                        ? ("portable_context" as const)
                        : ("delta_context" as const),
                      contextHandoffId: handoff.id,
                    },
                    createdBy: queuedMessage.createdBy,
                    error: null,
                    createdAt: now,
                    updatedAt: now,
                    consumedAt: now,
                  },
                },
                {
                  type: "context-handoff.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: handoff,
                },
              ]),
          ...(legacyImportRecoveryHandoff === null
            ? []
            : [
                {
                  type: "context-handoff.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: legacyImportRecoveryHandoff,
                },
              ]),
          ...(supersededForkTransfer === undefined
            ? []
            : [
                forkTransferSupersededEvent(
                  supersededForkTransfer,
                  queuedRun.id,
                  queuedRun.providerInstanceId,
                  now,
                ),
              ]),
          ...(handoffTurnItem === null
            ? []
            : [
                {
                  type: "turn-item.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  nodeId: rootNodeId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: handoffTurnItem,
                },
              ]),
          ...sessionsToDetach.map((session) => ({
            type: "provider-session.detached" as const,
            threadId,
            driver: session.driver,
            providerInstanceId: session.providerInstanceId,
            occurredAt: now,
            payload: {
              providerSessionId: session.id,
              detachedAt: now,
              reason: detachReason,
            },
          })),
          ...executionIdentityEvents,
          {
            type: "provider-thread.updated",
            threadId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: providerThread,
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: queuedRun.id,
            nodeId: rootNodeId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: notificationTurnItem(
              userTurnItem,
              queuedMessage,
              yield* notificationTasks(threadId, queuedMessage, projection.subagents),
            ),
          },
          {
            type: "run.updated",
            threadId,
            runId: queuedRun.id,
            nodeId: rootNodeId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: startingRun,
          },
        ],
        [
          ...sessionsToDetach.map((session) => ({
            id: `effect:${commandId}:provider-session.detach:${session.id}`,
            commandId,
            threadId,
            request: {
              type: "provider-session.detach" as const,
              providerSessionId: session.id,
              detail: detachReason,
              ...(canResumeAcrossInstances && activeProviderThread.providerSessionId === session.id
                ? { handoffProviderThread: activeProviderThread, handoffRunId: queuedRun.id }
                : {}),
            },
          })),
          {
            // A restart can return this run to the queue after its previous start effect was cancelled.
            id: `effect:${commandId}:provider-turn.start:${queuedRun.id}:${yield* idAllocator.allocate.event({ threadId, commandId })}`,
            commandId,
            threadId,
            request: { type: "provider-turn.start", runId: queuedRun.id },
          },
        ],
      );
      if (dequeueReservation.id !== undefined && Option.isSome(poolRouterOption)) {
        yield* poolRouterOption.value
          .bindReservationToRun(dequeueReservation.id, queuedRun.id)
          .pipe(Effect.ignore);
        dequeueReservation.bound = true;
      }
    },
    (effect, threadId, _planned, options) =>
      effect.pipe(
        Effect.catch((cause) => failQueuedRunStart(threadId, cause, options?.queuedRunId)),
      ),
  );

  // A provider failure hold leaves buffered wakes unheld, so a second pass starts the first one.
  const startNextQueuedRun = (...args: Parameters<typeof startNextQueuedRunOnce>) =>
    startNextQueuedRunOnce(...args).pipe(
      Effect.flatMap((wakeLeftUnheld) =>
        wakeLeftUnheld === true ? startNextQueuedRunOnce(args[0]) : Effect.void,
      ),
    );

  // A replayed receipt does not start again, so a failed start is retried here.
  const startNextQueuedRunAfterCommit = (
    reason: string,
    threadId: ThreadId,
    options: Parameters<typeof startNextQueuedRunOnce>[1],
    restore: AfterCommitRestore = asIs,
  ) =>
    restore(startNextQueuedRun(threadId, options)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Retrying a queued run start", { threadId, reason, cause }).pipe(
          Effect.andThen(
            retryAfterCommit(
              `start:${reason}:${threadId}`,
              threadDispatch.withLock(threadId, startNextQueuedRun(threadId, options)),
              { threadId, reason },
            ),
          ),
        ),
      ),
    );

  const readContinuationStartRetry = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [runId] },
    );
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (run === undefined) return;
    const delayMs = continuationStartRetryDelayMs(run, projection);
    if (delayMs !== undefined) return { run, delayMs };
  });

  // Under load a resumed provider can time out before taking the prompt; the restart still owes the turn.
  // Returns whether a retry is scheduled.
  const retryContinuationStart = Effect.fn("Orchestrator.retryContinuationStart")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    if (yield* projectionStore.hasRunInterruptRequest(threadId, runId)) return false;
    // RecoveryBudget already scheduled a crash/network/hang continuation for this run.
    if (Option.isSome(yield* effectOutbox.get(`effect:crash-continuation:${runId}`))) return false;
    const retry = yield* readContinuationStartRetry(threadId, runId);
    if (retry === undefined) return false;
    const { run, delayMs } = retry;
    const commandId = CommandId.make(`command:restart-continuation-retry:${run.id}`);
    // A start retry is not a crash: carry the recovery budget and cause forward unchanged.
    let previous: EffectOutbox.OrchestrationEffectV2["request"] | undefined;
    if (run.restartContinuationOfRunId !== undefined) {
      const restartPrev = yield* effectOutbox.get(
        `effect:restart-continuation:${run.restartContinuationOfRunId}`,
      );
      const prevEffect = Option.isSome(restartPrev)
        ? restartPrev
        : yield* effectOutbox.get(`effect:crash-continuation:${run.restartContinuationOfRunId}`);
      previous = Option.getOrUndefined(prevEffect)?.request;
    }
    const processLossCount =
      previous?.type === "provider-runtime.continue" ? previous.processLossCount : undefined;
    const cause = previous?.type === "provider-runtime.continue" ? previous.cause : undefined;
    const recovery = previous?.type === "provider-runtime.continue" ? previous.recovery : undefined;
    yield* writeSystemEvents(
      [],
      [
        {
          id: `effect:restart-continuation:${run.id}`,
          commandId,
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: run.id,
            ...(processLossCount === undefined ? {} : { processLossCount }),
            ...(cause === undefined ? {} : { cause }),
            ...(recovery === undefined ? {} : { recovery }),
          },
          availableAt: DateTime.add(yield* DateTime.now, { milliseconds: delayMs }),
        },
      ],
    );
    return true;
  });

  /**
   * A restart continuation loads its provider thread before its turn starts, and the provider
   * can keep work running for that turn. This stops that work once a Stop or a failure ended the
   * run with no retry to come. A server shutdown leaves the run active, and the next start
   * continues it.
   */
  const endRestartLoad = Effect.fn("Orchestrator.endRestartLoad")(
    function* (threadId: ThreadId, runId: RunId) {
      const run = yield* projectionStore.getRun(threadId, runId);
      if (
        run?.restartContinuationOfRunId === undefined ||
        (run.status !== "interrupted" && run.status !== "failed")
      )
        return;
      const { providerThreads } = yield* projectionStore.getThreadRecords(threadId, [
        "providerThreads",
      ]);
      const providerThread = providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      if (providerThread?.providerSessionId == null) return;
      const session = yield* providerSessions.get(providerThread.providerSessionId);
      if (Option.isNone(session) || session.value.endRestartLoad === undefined) return;
      // A retry that ended before its start left the load with the run it retries.
      yield* (
        session.value.retryRestartLoad?.({
          providerThread,
          runId: run.restartContinuationOfRunId,
          retryRunId: runId,
        }) ?? Effect.void
      );
      yield* session.value.endRestartLoad({ providerThread, runId });
    },
    Effect.catchCause((cause) => Effect.logWarning("Failed to end a restart load", { cause })),
  );

  // A hold waits for a person to review what they queued. Nobody reviews messages from agents,
  // the server or scheduled tasks, so a later completed run releases those unless it was stopped.
  const releaseUnattendedHolds = Effect.fn("Orchestrator.releaseUnattendedHolds")(function* (
    threadId: ThreadId,
    completedRunId: RunId,
  ) {
    const held = yield* projectionStore.getHeldQueuedRuns(threadId);
    if (held.length === 0) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "providerTurns", "turnItems"],
      {
        messageIds: held.map((run) => run.userMessageId),
        turnItemTypes: ["run_interrupt_request", "error"],
      },
    );
    const completedRunInterrupts = projection.turnItems.filter(
      (item) =>
        item.type === "run_interrupt_request" &&
        item.status === "completed" &&
        item.runId === completedRunId,
    );
    // Only the newest run completing shows the thread moved past the hold; a late or
    // bookkeeping update to an older run, overtaken by a failure or Stop, does not.
    if (
      latestExecutedRun(projection.runs)?.id !== completedRunId ||
      completedRunInterrupts.length > 0 ||
      worktreeSetupPending(projection)
    )
      return;
    const completedRun = projection.runs.find((run) => run.id === completedRunId);
    const chain =
      completedRun?.restartContinuationOfRunId === undefined
        ? []
        : walkContinuationChain(completedRun, projection.runs);
    const rootSourceRun = chain.length >= 2 ? chain[0] : undefined;
    const hasServerRestartAncestor = chain
      .slice(0, -1)
      .some((ancestor) => ancestor.status === "cancelled");
    // Multi-attempt provider recovery chains release queued runs held after the root failure;
    // server-restart continuations keep user holds intact for human review.
    const releasesCrashHolds =
      rootSourceRun !== undefined &&
      !hasServerRestartAncestor &&
      isProviderExitContinuationSource(
        rootSourceRun,
        projection.providerTurns,
        latestRootProviderFailure(rootSourceRun, projection.turnItems),
      );
    const failoverChain =
      completedRun?.failoverContinuationOfRunId === undefined
        ? []
        : walkFailoverChain(completedRun, projection.runs);
    const failoverRootRun = failoverChain.length >= 2 ? failoverChain[0] : undefined;
    // Completing a pool failover continuation also releases queued user messages held when the
    // root run hit a usage limit or provider error (fixes D8 frozen queued user messages).
    const releasesFailoverHolds = failoverRootRun !== undefined;
    const settings =
      releasesCrashHolds || releasesFailoverHolds
        ? yield* serverSettings.getSettings.pipe(Effect.orDie)
        : null;
    const { messages } = projection;
    const unattended = new Set(
      messages
        .filter((message) => message.createdBy !== "user" || message.scheduledTaskId !== undefined)
        .map((message) => message.id),
    );
    const now = yield* DateTime.now;
    const released = held.filter(
      (run) =>
        unattended.has(run.userMessageId) ||
        (((releasesCrashHolds &&
          rootSourceRun !== undefined &&
          run.ordinal > rootSourceRun.ordinal) ||
          (releasesFailoverHolds &&
            failoverRootRun !== undefined &&
            run.ordinal > failoverRootRun.ordinal)) &&
          !(
            run.workspacePreparation?.type === "worktree" && projection.thread.worktreePath === null
          ) &&
          (settings === null ||
            !instanceDisabledForProject(
              settings,
              projection.thread.projectId,
              queuedRunModelSelection(projection, run).instanceId,
            ))),
    );
    if (released.length === 0) return;
    yield* writeSystemEvents(
      released.map((run) => ({
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      })),
    );
  });

  // A provider that reports reads delivers a steered result when the agent reads it, and the
  // read commits apart from its accept. A result read in these runs that its cohort still
  // claims, after a crash or a failed accept, is accepted here before anything offers it again.
  // The accept names the item, so a failed one is planned again by the next pass.
  const acceptReadResults = Effect.fn("Orchestrator.acceptReadResults")(function* (
    threadId: ThreadId,
    hostRunIds: ReadonlyArray<RunId>,
  ) {
    if (hostRunIds.length === 0) return false;
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["notification"],
      turnItemStatuses: ["completed"],
      turnItemRunIds: hostRunIds,
    });
    if (turnItems.length === 0) return false;
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageRunIds: hostRunIds,
      messageRoles: ["user"],
    });
    // A notification item names no message, so its run's messages are matched by item id.
    const read = messages.flatMap((message) => {
      const ownership = message.delegatedCompletion;
      const itemId = idAllocator.derive.userTurnItem({ messageId: message.id });
      return ownership !== undefined &&
        turnItems.some((item) => item.id === itemId && item.runId === message.runId)
        ? [{ message, ownership, itemId }]
        : [];
    });
    if (read.length === 0) return false;
    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
      runIds: [...hostRunIds, ...read.map(({ ownership }) => ownership.parentRunId)],
    });
    const hostProviderThreadIds = [
      ...new Set(
        read.flatMap(({ message }) => {
          const host = runs.find((run) => run.id === message.runId);
          return host?.providerThreadId == null ? [] : [host.providerThreadId];
        }),
      ),
    ];
    const { providerThreads } =
      hostProviderThreadIds.length === 0
        ? { providerThreads: [] }
        : yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
            providerThreadIds: hostProviderThreadIds,
          });
    let accepted = false;
    for (const { message, ownership, itemId } of read) {
      const host = runs.find((run) => run.id === message.runId);
      const cohort = runs.find((run) => run.id === ownership.parentRunId)?.delegatedCompletion;
      if (
        host === undefined ||
        // A result that started its own run is delivered when that run ends.
        host.userMessageId === message.id ||
        cohort?.disposition !== "open" ||
        cohort.delivery?.messageId !== message.id ||
        cohort.delivery.generation !== ownership.generation
      )
        continue;
      // Check the steer's own session first, then the host thread's session (including detached rows),
      // and fall back to static adapter capabilities only when no session record exists.
      const steerSessionIds = (yield* effectOutbox
        .steers(threadId, message.id)
        .pipe(Effect.orElseSucceed(() => [])))
        .flatMap((effect) =>
          effect.request.type === "provider-turn.steer" ? [effect.request.providerSessionId] : [],
        )
        .toReversed();
      const threadSessionId =
        host.providerThreadId === null
          ? null
          : (providerThreads.find((candidate) => candidate.id === host.providerThreadId)
              ?.providerSessionId ?? null);
      const candidateSessionIds = [
        ...new Set([...steerSessionIds, ...(threadSessionId === null ? [] : [threadSessionId])]),
      ];
      const { providerSessions } =
        candidateSessionIds.length === 0
          ? { providerSessions: [] }
          : yield* projectionStore.getThreadRecords(threadId, ["providerSessions"], {
              providerSessionIds: candidateSessionIds,
            });
      const resolvedSession = candidateSessionIds
        .map((sessionId) => providerSessions.find((session) => session.id === sessionId))
        .find((session) => session !== undefined);
      const confirmsRead =
        resolvedSession !== undefined
          ? resolvedSession.capabilities.turns.activeSteeringConfirmsRead === true
          : yield* providerAdapters.get(host.providerInstanceId).pipe(
              Effect.flatMap((adapter) => adapter.getCapabilities()),
              Effect.map((capabilities) => capabilities.turns.activeSteeringConfirmsRead === true),
              Effect.orElseSucceed(() => false),
            );
      if (!confirmsRead) continue;
      yield* dispatchWithReceiptEffect({
        type: "notification.delivery.accept",
        commandId: CommandId.make(`${READ_RESULT_COMMAND_PREFIX}${itemId}`),
        threadId,
        messageId: message.id,
      });
      accepted = true;
    }
    return accepted;
  });

  // The title model cannot hear a voice message, so a thread opened by one is named from metadata
  // alone. Once the first reply shows what was asked, title the thread again from the conversation.
  const retitleVoiceThread = Effect.fn("Orchestrator.retitleVoiceThread")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    if (run.status !== "completed" || run.ordinal !== 1) return;
    const commandId = CommandId.make(`command:voice-thread-title:${run.id}`);
    const effect = pendingThreadTitleGenerationEffect(commandId, threadId, { type: "regenerate" });
    if (Option.isSome(yield* effectOutbox.get(effect.id))) return;
    const { thread, messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages[0];
    if (
      message === undefined ||
      message.attachments.length === 0 ||
      !message.attachments.every((attachment) => voiceMessageDuration(attachment) !== null)
    )
      return;
    // The composer puts an inline chip for each recording in the text; only those count as empty.
    const voiceIds = new Set(message.attachments.map((attachment) => attachment.id));
    const voiceChips = new Set(
      (message.context?.records ?? []).flatMap((record) =>
        record.kind === "file" && "attachmentId" in record && voiceIds.has(record.attachmentId)
          ? [record.contextId]
          : [],
      ),
    );
    const prose = replaceComposerContextReferences(message.text, (reference) =>
      reference.kind === "file" && voiceChips.has(reference.contextId) ? "" : reference.source,
    ).trim();
    if (
      (prose.length > 0 && !isAttachmentOnlyBootstrapPrompt(prose)) ||
      // false: title generation settled the seed; a pending request: one is on its way.
      // Anything else was chosen by the user or a launch and stays.
      !(thread.titleRenamed === false || thread.titleRegeneration != null)
    )
      return;
    const now = yield* DateTime.now;
    yield* writeSystemEvents(
      [
        {
          type: "thread.metadata-updated",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...thread,
            titleRegeneration: { requestId: commandId, startedAt: now },
            updatedAt: now,
          },
        },
      ],
      [effect],
    );
  });

  // A run completes before its turn-end checkpoint capture. Steers and queued turns advance when
  // the capture commits and repeats the update, after the deliveries ahead of it on the lane.
  const awaitsCheckpointCapture = (run: OrchestrationV2Run) =>
    run.status !== "completed" || run.checkpointId !== null
      ? Effect.succeed(false)
      : effectOutbox
          .get(RunExecutionService.checkpointCaptureEffectId(run.id, run.activeAttemptId))
          .pipe(
            Effect.map(
              Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
            ),
            Effect.orElseSucceed(() => false),
          );

  const runAwaitingCapture = Effect.fn("Orchestrator.runAwaitingCapture")(function* (
    threadId: ThreadId,
  ) {
    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting"],
      includeLatestExecutedRun: true,
    });
    const latest = latestStartedRun(runs);
    return latest !== undefined && (yield* awaitsCheckpointCapture(latest)) ? latest : undefined;
  });

  const hasUnsettledCheckpointCapture = Effect.fn("Orchestrator.hasUnsettledCheckpointCapture")(
    (threadId: ThreadId) =>
      effectOutbox
        .hasUnsettledCheckpointCapture(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const getWorkspaceMoveBlocker: OrchestratorV2Shape["getWorkspaceMoveBlocker"] = Effect.fn(
    "Orchestrator.getWorkspaceMoveBlocker",
  )(function* (records) {
    if (threadHasUnfinishedWork(records)) return "unfinished-work" as const;
    return (yield* hasUnsettledCheckpointCapture(records.thread.id))
      ? ("checkpoint-capture" as const)
      : null;
  });

  const awaitLatestRunCapture = Effect.fn("Orchestrator.awaitLatestRunCapture")(
    function* (threadId: ThreadId) {
      const latest = yield* runAwaitingCapture(threadId);
      if (latest === undefined) return;
      yield* effectOutbox.awaitSettled(
        RunExecutionService.checkpointCaptureEffectId(latest.id, latest.activeAttemptId),
      );
    },
    (effect) => Effect.ignore(effect),
  );

  const awaitActiveSteerDelivery = Effect.fn("Orchestrator.awaitActiveSteerDelivery")(
    function* (
      threadId: ThreadId,
      delivery?: { readonly messageId: MessageId; readonly runId: RunId },
    ) {
      const effectIds = yield* effectOutbox.listUnsettledSteerEffectIds(
        threadId,
        delivery?.messageId,
      );
      yield* Effect.forEach(effectIds, effectOutbox.awaitSettled, { discard: true });
      // requeueUnreadSteers cannot move an unread prompt until its host checkpoint settles.
      if (delivery !== undefined) {
        yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${delivery.runId}`);
      }
    },
    (effect) => Effect.ignore(effect),
  );

  // A launch without a message prepares its worktree with no run to queue behind. A message
  // waits for it, outside the thread lock the bind needs, rather than start in the checkout.
  const awaitLaunchWorktree = Effect.fn("Orchestrator.awaitLaunchWorktree")(
    function* (threadId: ThreadId) {
      if (!(yield* worktreeSetupTracker.workspaceIsHeld(threadId))) return;
      const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      if (thread.worktreePath !== null || runs.some(isActiveRun)) return;
      yield* worktreeSetupTracker.awaitWorkspaceRelease(threadId);
    },
    (effect) => Effect.ignore(effect),
  );

  const ensureLaunchWorktree = Effect.fn("Orchestrator.ensureLaunchWorktree")(function* (
    command: Extract<DispatchCommand, { readonly type: "message.dispatch" }>,
  ) {
    yield* awaitLaunchWorktree(command.threadId);
    const failure = yield* worktreeSetupTracker.workspaceFailure(command.threadId);
    if (failure === null) return;
    const { thread } = yield* projectionStore
      .getThreadRecords(command.threadId, [])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.worktreePath !== null) {
      yield* worktreeSetupTracker.clearWorkspaceFailure(command.threadId);
      return;
    }
    return yield* new OrchestratorCommandRejectedError({
      commandId: command.commandId,
      commandType: command.type,
      cause: `This thread's worktree could not be created, so it will not run in the project's own checkout. Launch a new thread to try again. ${failure}`,
    });
  });

  // A steer still pending after its run ended was never read: the provider marks one it read
  // completed. It runs next, in its place among waiting messages. After Stop a person's steer
  // still runs next and a notice waits held.
  const isUnreadSteer = (item: OrchestrationV2TurnItem) =>
    item.type === "user_message" &&
    item.status === "pending" &&
    (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer");

  const requeueUnreadSteers = Effect.fn("Orchestrator.requeueUnreadSteers")(function* (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
    options?: { readonly ignoreCrashContinuationOfRunId?: RunId },
  ) {
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message", "notification"],
      turnItemStatuses: ["pending"],
      ...(runIds === undefined ? {} : { turnItemRunIds: runIds }),
    });
    // A notification is pending only as a steer; a user message also waits pending in the queue.
    const unread = turnItems.filter((item) => item.type === "notification" || isUnreadSteer(item));
    if (unread.length === 0) return;
    const projection = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"], {
      messageIds: unread.flatMap((item) => (item.type === "user_message" ? [item.messageId] : [])),
    });
    // A notification item names no message, so its run's messages are matched by item id.
    const noticeRunIds = [
      ...new Set(
        unread.flatMap((item) =>
          item.type === "notification" && item.runId !== null ? [item.runId] : [],
        ),
      ),
    ];
    const notices =
      noticeRunIds.length === 0
        ? []
        : (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
            messageRunIds: noticeRunIds,
            messageRoles: ["user"],
          })).messages;
    const placed = [];
    for (const item of unread) {
      const run = projection.runs.find((candidate) => candidate.id === item.runId);
      if (
        run === undefined ||
        isActiveRun(run) ||
        (yield* awaitsCheckpointCapture(run)) ||
        (run.status === "failed" &&
          run.id !== options?.ignoreCrashContinuationOfRunId &&
          (yield* awaitsRestartContinuation(run)))
      )
        continue;
      const message = (item.type === "user_message" ? projection.messages : notices).find(
        (candidate) =>
          candidate.runId === item.runId &&
          (item.type === "user_message"
            ? candidate.id === item.messageId
            : idAllocator.derive.userTurnItem({ messageId: candidate.id }) === item.id),
      );
      const now = yield* DateTime.now;
      if (item.type === "notification") {
        const cohort = projection.runs.find(
          (candidate) => candidate.id === message?.delegatedCompletion?.parentRunId,
        )?.delegatedCompletion;
        // Nothing is left to deliver: the message moved on without this item, or its result
        // was accepted or disposed. A notice queued again is closed by the commit that queues
        // it, so one whose dispatch fails or never runs stays pending for the next pass.
        if (
          message === undefined ||
          (message.delegatedCompletion !== undefined &&
            (cohort?.disposition !== "open" ||
              cohort.delivery?.messageId !== message.id ||
              cohort.delivery.taskIds.length === 0))
        ) {
          yield* writeSystemEvents([
            {
              type: "turn-item.updated",
              threadId,
              runId: run.id,
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
            },
          ]);
          continue;
        }
      }
      if (message === undefined) continue;
      const stopped = yield* projectionStore.hasRunInterruptRequest(threadId, run.id);
      // The message's first steer effect recorded which runs were queued before it was sent; a
      // promotion's latest steer effect saved its place in the queue.
      const steers = (yield* effectOutbox.steers(threadId, message.id)).flatMap((effect) =>
        effect.request.type === "provider-turn.steer" ? [effect.request] : [],
      );
      const steer = steers[0];
      const afterMessageIds = steers.at(-1)?.steerFollowUpAfterMessageIds;
      const afterRunOrdinal = Math.max(
        0,
        Math.min(
          steer?.steerFollowUpAfterRunOrdinal ??
            Math.max(...projection.runs.map((candidate) => candidate.ordinal)),
          ...projection.runs.flatMap((candidate) =>
            candidate.userMessageId === message.id ? [candidate.ordinal - 1] : [],
          ),
        ),
      );
      // Nobody is told about a notice Stop dropped, so it waits held instead of being reported.
      placed.push({
        item,
        run,
        message,
        steer,
        afterRunOrdinal,
        afterMessageIds,
        held: stopped && item.type === "notification",
      });
    }
    // Each requeue starts the queue once it commits, so earlier places go first. A held notice
    // goes last: queued first, it would hold every steer placed behind it.
    placed.sort(
      (left, right) =>
        Number(left.held) - Number(right.held) ||
        // A promotion's saved place names the messages that go ahead of it.
        Number(left.afterMessageIds?.includes(right.message.id) === true) -
          Number(right.afterMessageIds?.includes(left.message.id) === true) ||
        left.afterRunOrdinal - right.afterRunOrdinal ||
        left.item.ordinal - right.item.ordinal,
    );
    for (const { run, message, steer, afterRunOrdinal, afterMessageIds, held } of placed) {
      const followUp = {
        type: "message.dispatch",
        commandId: CommandId.make(`${UNREAD_STEER_COMMAND_PREFIX}${run.id}:${message.id}`),
        threadId,
        messageId: message.id,
        ...(held
          ? { steerMissedRunId: run.id }
          : {
              steerFollowUpOfRunId: run.id,
              steerFollowUpAfterRunOrdinal: afterRunOrdinal,
              ...(afterMessageIds === undefined
                ? {}
                : { steerFollowUpAfterMessageIds: afterMessageIds }),
            }),
        ...(message.followsThreadSelection === true
          ? {}
          : { modelSelection: steer?.modelSelection ?? run.modelSelection }),
        text: message.text,
        ...(message.context ? { context: message.context } : {}),
        attachments: message.attachments,
        ...(message.delegatedCompletion === undefined
          ? {}
          : { delegatedCompletion: message.delegatedCompletion }),
        ...(message.notification === undefined ? {} : { notification: message.notification }),
        dispatchMode: { type: "queue_after_active" },
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        ...(message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
        ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
        ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
      } as const;
      yield* dispatchWithReceiptEffect(followUp).pipe(
        // Older servers recorded planning failures permanently. Only a confirmed
        // rejection may switch IDs, and recovery must reuse the same retry ID.
        Effect.catchTags({
          OrchestratorCommandPreviouslyRejectedError: () =>
            dispatchWithReceiptEffect({
              ...followUp,
              commandId: CommandId.make(`command:unread-steer-retry:${run.id}:${message.id}`),
            }),
        }),
        Effect.retry({ times: 1, while: (cause) => cause._tag === "OrchestratorProjectionError" }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to requeue an unread steer", {
            threadId,
            messageId: message.id,
            cause,
          }),
        ),
      );
    }
  });

  const resumeQueuedRuns = Effect.gen(function* () {
    const threadIds = yield* projectionStore.getRecoveryThreadIds("queued-runs");
    let resumed = 0;
    for (const threadId of threadIds) {
      const resumedThread = yield* Effect.gen(function* () {
        if (!(yield* projectionStore.canStartQueuedRun(threadId))) return false;
        yield* threadDispatch.withLock(threadId, startNextQueuedRun(threadId));
        return true;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to resume queued V2 run after recovery", {
            threadId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (resumedThread) {
        resumed += 1;
      }
    }
    return resumed;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:system:resume-queued-runs"),
          commandType: "message.dispatch",
          cause,
        }),
    ),
  );

  const dispatchDelegatedTaskCompletionDeliveryResolution = Effect.fn(
    "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution",
  )(function* (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "delegated_task.completion-delivery.acknowledge"
          | "delegated_task.completion-delivery.dispose";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["subagents"], {
      subagentIds: [command.taskId],
    });
    const task = projection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      });
    }
    const state =
      command.type === "delegated_task.completion-delivery.acknowledge"
        ? "acknowledged"
        : "disposed";
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const {
      runs: [parentRun],
    } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: task.runId === null ? [] : [task.runId],
    });
    // A late wait can arrive after finalization held the result for its still-live spawning run.
    if (isUnobservedAcknowledgement(command)) {
      if (
        !isTerminalDelegatedTaskStatus(task.status) ||
        task.completionDelivery?.state !== "pending"
      )
        return {};
      if (parentRun !== undefined && isLiveRun(parentRun)) return {};
      const records = yield* loadProjectionForCommand(
        command,
        ["runs", "subagents", "messages", "providerTurns"],
        { messageRoles: ["user"] },
      );
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection: records,
        parentRun,
        task,
        updatedTask: task,
        now,
      }).pipe(mapDispatchError(command));
      if (plan.task.completionDelivery?.state === "pending") return {};
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: plan.task,
      });
      for (const event of delegatedCompletionPlanEvents(
        command.parentThreadId,
        plan,
        projection.thread.providerInstanceId,
        now,
      )) {
        yield* emitEvent(event);
      }
      return plan.parentRun === undefined ? {} : { parentRunId: plan.parentRun.id };
    }
    // task_status and oni_thread_read use distinct command IDs, so two
    // valid observations can race after their read preflight. Re-emit the
    // existing task row so the second dispatch is a successful idempotent
    // no-op rather than "already acknowledged/disposed" or empty-events.
    if (
      task.completionDelivery?.state === state ||
      (command.type === "delegated_task.completion-delivery.acknowledge" &&
        task.completionDelivery?.state === "disposed")
    ) {
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: task,
      });
      return {};
    }
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      completionDelivery: {
        state,
        observedByRunId:
          command.type === "delegated_task.completion-delivery.acknowledge"
            ? command.observedByRunId
            : null,
      },
      updatedAt: now,
    };
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: updatedTask,
    });

    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined
    ) {
      return {};
    }
    if (!delivery.taskIds.includes(task.id)) {
      return {};
    }

    const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
      messageRoles: ["user"],
      messageIds: [delivery.messageId],
    });
    const deliveryRunId = completionDeliveryMessage({ messages }, delivery)?.runId ?? null;
    const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: deliveryRunId === null ? [] : [deliveryRunId],
    });
    const deliveryProjection = { messages, runs };
    const remainingTaskIds = delivery.taskIds.filter((taskId) => taskId !== task.id);
    const deliveryRun = completionDeliveryRun(deliveryProjection, delivery);
    const terminalSteeredHost =
      deliveryRun !== undefined &&
      deliveryRun.userMessageId !== delivery.messageId &&
      delegatedTaskTerminalStatus(deliveryRun.status) !== null;
    const steersInFlightCheck =
      remainingTaskIds.length === 0 &&
      terminalSteeredHost &&
      !(yield* awaitsCheckpointCapture(deliveryRun))
        ? yield* effectOutbox
            .steersInFlight({ threadId: command.parentThreadId, messageId: delivery.messageId })
            .pipe(
              Effect.map((effects) => ({ ok: true as const, count: effects.length })),
              Effect.catch((cause) =>
                Effect.logWarning(
                  "Deferring emptied steered delivery cleanup after in-flight steer lookup failed",
                  {
                    threadId: command.parentThreadId,
                    runId: deliveryRun.id,
                    messageId: delivery.messageId,
                    cause,
                  },
                ).pipe(Effect.as({ ok: false as const })),
              ),
            )
        : undefined;
    const deferredReconcileHostRunId =
      steersInFlightCheck?.ok === false && deliveryRun !== undefined ? deliveryRun.id : undefined;
    const steeredHostClearable =
      deliveryRun !== undefined &&
      steersInFlightCheck?.ok === true &&
      steersInFlightCheck.count === 0;
    const clearDelivery =
      remainingTaskIds.length === 0 &&
      (deliveryRun === undefined || deliveryRun.status === "queued" || steeredHostClearable);
    const stoppedHost =
      steeredHostClearable &&
      deliveryRun !== undefined &&
      (yield* projectionStore
        .hasRunInterruptRequest(command.parentThreadId, deliveryRun.id)
        .pipe(mapDispatchError(command)));
    const heldQueued = deliveryRun?.status === "queued" && deliveryRun.queueHeld === true;
    const parentIsLive = hasLiveRun({ runs: [parentRun] });
    const pendingSiblings =
      clearDelivery &&
      !stoppedHost &&
      !heldQueued &&
      projection.thread.archivedAt === null &&
      projection.thread.deletedAt === null &&
      cohort.disposition === "open"
        ? (yield* loadProjectionForCommand(command, ["subagents"], {
            subagentRunIds: [parentRun.id],
            omitSettledSubagents: true,
          })).subagents.filter(
            (candidate) =>
              candidate.id !== task.id &&
              candidate.origin === "app_owned" &&
              candidate.runId === parentRun.id &&
              candidate.completionDelivery?.state === "pending" &&
              isTerminalDelegatedTaskStatus(candidate.status) &&
              (!parentIsLive || candidate.completionWake === "always"),
          )
        : [];
    const pendingReopenedFromRunId =
      (steeredHostClearable && deliveryRun !== undefined && deliveryRun.status === "failed"
        ? deliveryRun.id
        : undefined) ??
      delivery.reopenedFromRunId ??
      cohort.reopenedFromRunId;
    const nextDelivery =
      pendingSiblings.length === 0
        ? null
        : {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId: command.parentThreadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(
                    projectionStore.getMessageCount(command.parentThreadId),
                  )) + 1,
              }),
            ),
            taskIds: pendingSiblings.map((candidate) => candidate.id),
            ...(pendingReopenedFromRunId === undefined
              ? {}
              : { reopenedFromRunId: pendingReopenedFromRunId }),
          };
    const { reopenedFromRunId: _consumedReopenedFromRunId, ...cohortBase } = cohort;
    const updatedCohort: OrchestrationV2DelegatedCompletionCohort = {
      ...(nextDelivery === null ? cohort : cohortBase),
      ...(clearDelivery && heldQueued && pendingReopenedFromRunId !== undefined
        ? { reopenedFromRunId: pendingReopenedFromRunId }
        : {}),
      nextGeneration: nextDelivery === null ? cohort.nextGeneration : cohort.nextGeneration + 1,
      delivery: clearDelivery
        ? nextDelivery
        : {
            ...delivery,
            taskIds: remainingTaskIds,
          },
    };
    for (const sibling of pendingSiblings) {
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: sibling.id,
        driver: sibling.driver,
        providerInstanceId: sibling.providerInstanceId,
        occurredAt: now,
        payload: {
          ...sibling,
          completionDelivery: { state: "claimed", observedByRunId: null },
          updatedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: command.parentThreadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: updatedCohort,
      },
    });

    if (deliveryRun?.status === "queued") {
      if (remainingTaskIds.length === 0) {
        const rootNodeFilter = {
          nodeIds: deliveryRun.rootNodeId === null ? [] : [deliveryRun.rootNodeId],
        };
        yield* emitQueuedRunCancellation({
          command,
          events,
          // Attempts have no id filter; a wake that never started has no attempt to cancel.
          projection:
            deliveryRun.activeAttemptId === null
              ? {
                  attempts: [],
                  ...(yield* loadProjectionForCommand(command, ["nodes"], rootNodeFilter)),
                }
              : yield* loadProjectionForCommand(command, ["nodes", "attempts"], rootNodeFilter),
          run: deliveryRun,
          now,
        });
        return { parentRunId: parentRun.id };
      }
      const message = completionDeliveryMessage(deliveryProjection, delivery);
      if (message !== undefined) {
        const { subagents: remainingTasks } = yield* loadProjectionForCommand(
          command,
          ["subagents"],
          { subagentIds: remainingTaskIds },
        );
        yield* emitEvent({
          type: "message.updated",
          threadId: command.parentThreadId,
          runId: deliveryRun.id,
          ...(deliveryRun.rootNodeId === null ? {} : { nodeId: deliveryRun.rootNodeId }),
          providerInstanceId: deliveryRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...message,
            text: delegatedCompletionWakeDetail(remainingTaskIds, remainingTasks),
            delegatedCompletion: {
              parentRunId: parentRun.id,
              generation: delivery.generation,
              taskIds: remainingTaskIds,
            },
            updatedAt: now,
          },
        });
      }
    }
    return {
      parentRunId: parentRun.id,
      ...(deferredReconcileHostRunId === undefined ? {} : { deferredReconcileHostRunId }),
    } as {
      readonly parentRunId?: RunId;
      readonly deferredReconcileHostRunId?: RunId;
    };
  });

  type CompletionRecords = Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">;
  type CompletionDisposal =
    | { readonly cancelQueuedDelivery: false; readonly projection: CompletionRecords }
    | {
        readonly cancelQueuedDelivery?: true;
        readonly projection: CompletionRecords &
          Pick<OrchestrationV2ThreadProjection, "messages" | "nodes" | "attempts">;
      };

  const disposeDelegatedCompletionCohort = Effect.fn(
    "Orchestrator.disposeDelegatedCompletionCohort",
  )(function* (
    input: CompletionDisposal & {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly parentRunId: RunId;
      readonly disposition: "stopped" | "disposed";
      readonly now: DateTime.Utc;
      // An interrupted or cancelled wake disposes only the results it carried. The cohort stays
      // open, and its delivery stays the wake's, so the wake's terminal reserves any sibling's result.
      readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
    },
  ) {
    const parentRun = input.projection.runs.find((candidate) => candidate.id === input.parentRunId);
    if (parentRun === undefined) {
      return;
    }
    const cohort = parentRun.delegatedCompletion;
    const tasks = input.projection.subagents.filter(
      (candidate) => candidate.origin === "app_owned" && candidate.runId === input.parentRunId,
    );
    if (cohort === undefined && tasks.length === 0) {
      return;
    }
    const emitEvent = emit(input.events, input.command);
    const wakeTaskIds = input.interruptedWakeTaskIds;
    const keptTaskIds = new Set(
      wakeTaskIds !== undefined && cohort?.disposition === "open"
        ? tasks
            .filter(
              (task) =>
                !wakeTaskIds.includes(task.id) &&
                task.completionDelivery?.state !== "acknowledged" &&
                task.completionDelivery?.state !== "delivered" &&
                task.completionDelivery?.state !== "disposed",
            )
            .map((task) => task.id)
        : [],
    );
    const nextCohort =
      keptTaskIds.size > 0
        ? cohort!
        : ({
            disposition: cohort?.disposition === "disposed" ? "disposed" : input.disposition,
            nextGeneration: cohort?.nextGeneration ?? 1,
            delivery: null,
          } as const);
    yield* emitEvent({
      type: "run.updated",
      threadId: parentRun.threadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: input.now,
      payload: {
        ...parentRun,
        delegatedCompletion: nextCohort,
      },
    });
    for (const task of tasks) {
      if (
        keptTaskIds.has(task.id) ||
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "delivered" ||
        task.completionDelivery?.state === "disposed"
      ) {
        continue;
      }
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentRun.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...task,
          completionDelivery: {
            state: "disposed",
            observedByRunId: null,
          },
          updatedAt: input.now,
        },
      });
    }
    if (keptTaskIds.size > 0 || input.cancelQueuedDelivery === false) return;
    const deliveryRun = completionDeliveryRun(input.projection, cohort?.delivery);
    if (deliveryRun?.status === "queued") {
      yield* emitQueuedRunCancellation({
        command: input.command,
        events: input.events,
        projection: input.projection,
        run: deliveryRun,
        now: input.now,
      });
    }
  });

  const disposeAllDelegatedCompletionCohorts = (input: {
    readonly command: OrchestrationV2Command;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: CompletionRecords;
    readonly now: DateTime.Utc;
  }) =>
    Effect.forEach(
      Array.from(
        new Set([
          ...input.projection.runs
            .filter((run) => run.delegatedCompletion !== undefined)
            .map((run) => run.id),
          ...input.projection.subagents
            .filter((task) => task.origin === "app_owned" && task.runId !== null)
            .map((task) => task.runId!),
        ]),
      ),
      (parentRunId) =>
        disposeDelegatedCompletionCohort({
          ...input,
          parentRunId,
          disposition: "disposed",
          cancelQueuedDelivery: false,
        }),
      { concurrency: 1, discard: true },
    );

  const nativeImportProviderThreadId = (
    instanceId: ProviderInstanceId,
    ref: { readonly driver: ProviderDriverKind; readonly nativeId: string },
  ) =>
    idAllocator.derive.providerThread({
      driver: ref.driver,
      providerInstanceId: instanceId,
      nativeThreadId: ref.nativeId,
    });

  const dispatchThreadCreate = Effect.fn("orchestrationV2.dispatch.threadCreate")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": command.threadId,
      "orchestration_v2.driver": command.modelSelection.instanceId,
    });

    // Tombstones reserve their ids too; recreating one would overwrite its history.
    const existing = yield* findThread(command.threadId);
    if (existing !== null) {
      return yield* new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    // Clients hide groups while the setting is off. A thread one still asks to group starts ungrouped.
    const group =
      command.group !== undefined &&
      (yield* serverSettings.getSettings.pipe(Effect.orDie)).threadGroupsEnabled
        ? command.group
        : undefined;
    const thread: OrchestrationV2AppThread = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      id: command.threadId,
      projectId: command.projectId,
      title: command.title,
      ...(command.titleRenamed === true ? { titleRenamed: true } : {}),
      providerInstanceId: command.modelSelection.instanceId,
      modelSelection: command.modelSelection,
      ...(command.accountRouting === undefined ? {} : { accountRouting: command.accountRouting }),
      runtimeMode: command.runtimeMode,
      interactionMode: command.interactionMode,
      branch: command.branch,
      worktreePath: command.worktreePath,
      ...(command.toolOverrides === undefined ? {} : { toolOverrides: command.toolOverrides }),
      ...(group === undefined ? {} : { group }),
      activeProviderThreadId: null,
      pullRequests: [],
      ...(command.linkOrigin === undefined ? {} : { linkOrigin: command.linkOrigin }),
      // Only stamped work names a remote parent, so a client cannot claim one.
      ...(command.linkOrigin === undefined || command.delegatedFrom === undefined
        ? {}
        : { delegatedFrom: command.delegatedFrom }),
      ...(command.workflowRun === undefined ? {} : { workflowRun: command.workflowRun }),
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: command.threadId,
        ...(command.workflowRun === undefined ? {} : { workflowStep: true }),
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    yield* emitEvent({
      type: "thread.created",
      threadId: command.threadId,
      providerInstanceId: command.modelSelection.instanceId,
      occurredAt: now,
      payload: thread,
    });
    if (command.importedNativeThread !== undefined) {
      const providerThreadId = nativeImportProviderThreadId(
        command.modelSelection.instanceId,
        command.importedNativeThread.ref,
      );
      // Deleted threads retain provider records referenced by their runs.
      const retained = yield* projectionStore
        .hasProviderThread(command.threadId, providerThreadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const importedContinuationKey =
        providerAdapters.getMetadata !== undefined
          ? yield* providerAdapters.getMetadata(command.modelSelection.instanceId).pipe(
              Effect.map((meta) => meta.continuationKey),
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: command.importedNativeThread.ref.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: retained
            ? IdAllocator.deriveReimportedProviderThread(providerThreadId, command.threadId)
            : providerThreadId,
          driver: command.importedNativeThread.ref.driver,
          providerInstanceId: command.modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: command.threadId,
          ownerNodeId: null,
          nativeThreadRef: command.importedNativeThread.ref,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          contextUsage: null,
          nativeMetadata: command.importedNativeThread.metadata ?? null,
          ...(importedContinuationKey === undefined
            ? {}
            : { continuationKey: importedContinuationKey }),
          createdAt: now,
          updatedAt: now,
        },
      });
    }
  });

  const dispatchThreadVisit = Effect.fn("orchestrationV2.dispatch.threadVisit")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.visit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is deleted.`,
      });
    }
    const visitedAt = DateTime.make(command.visitedAt);
    if (Option.isNone(visitedAt)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} visit time ${command.visitedAt} is not a valid timestamp.`,
      });
    }
    const movesForward =
      thread.lastVisitedAt === null ||
      DateTime.toEpochMillis(visitedAt.value) > DateTime.toEpochMillis(thread.lastVisitedAt);
    const occurredAt = yield* DateTime.now;
    // Opens are timed by the server clock so devices with skewed clocks agree.
    const opens = command.opened
      ? recordThreadOpen(
          thread.opens ?? null,
          DateTime.toEpochMillis(occurredAt),
          command.searchQuery,
        )
      : null;
    if (!movesForward && opens === null) return;
    // Viewing a thread changes read state only. Loading its transcript, bumping
    // updatedAt, or copying the thread into the event makes a read receipt scale with it.
    yield* emit(
      events,
      command,
    )({
      type: "thread.visit-recorded",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt,
      payload: {
        lastVisitedAt: movesForward ? visitedAt.value : thread.lastVisitedAt,
        ...(opens ? { opens } : {}),
      },
    });
  });

  // Recheck under the lock after reading the host. Record the watch first so wake events carry it.
  const dispatchPullRequestWatchSync = Effect.fn("orchestrationV2.dispatch.pullRequestWatchSync")(
    function* (
      command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "thread.pull-request-watch.sync" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const { others = [], wake, ...primary } = command;
      const entries = [
        { ...primary, includesRemarks: wake?.includesRemarks },
        ...others.map((other) => ({
          type: primary.type,
          commandId: primary.commandId,
          threadId: primary.threadId,
          ...other,
        })),
      ].map((entry) => {
        const key = normalizeThreadPullRequestKey(entry);
        const link = threadPullRequestsOf(thread).find(
          (candidate) =>
            candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, key),
        );
        return { entry, key, link };
      });
      const inactive =
        thread.archivedAt !== null ||
        thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        thread.handoff?.state === "departing" ||
        thread.handoff?.state === "departed" ||
        isProviderNativeSubagentThread(thread);
      // An idle thread dispatches immediately, bypassing queued-wake validation.
      const outdated = entries.map(
        ({ entry, link }) =>
          wake?.notification.source.kind === "monitor" &&
          entry.watch !== null &&
          pullRequestSnapshotEndsWatch(link?.snapshot ?? null, entry.startedAt),
      );
      // A push or rerun during the read makes its news on checks and conflicts the replaced head's,
      // and an idle thread would start it at once. The read after the push reports it instead.
      const raced = entries.some(
        ({ entry, link }) =>
          entry.watch !== null &&
          entry.includesRemarks !== true &&
          entry.checksPendingBefore !== undefined &&
          link?.watch?.checksPending === undefined,
      );
      if (
        entries.some(
          ({ entry, link }) =>
            link?.watch?.startedAt !== entry.startedAt ||
            (entry.watch !== null && entry.pushedAtBefore !== link.watch.pushedAt),
        ) ||
        (wake && (inactive || raced)) ||
        // One wake cannot drop the news of just some of its pull requests; the sender splits it.
        (entries.length > 1 && outdated.some(Boolean))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            "The pull request watch ended, its thread settled or a push replaced its head while it was read.",
        });
      }
      for (const { entry } of entries) {
        const { includesRemarks: _, ...mutation } = entry;
        yield* dispatchThreadMutation(mutation, events, effects);
      }
      if (wake === undefined || outdated[0]) return;
      const { sections, ...wakeMessage } = wake;
      const stamps = entries.map(({ entry, key }, index) => ({
        ...key,
        watchStartedAt: entry.startedAt,
        headSha: entry.includesRemarks === true ? null : (entry.watch?.headSha ?? null),
        ...(entry.watch === null ? { watchEnded: true } : {}),
        ...(entries.length > 1 && sections?.[index] !== undefined
          ? { section: sections[index] }
          : {}),
      }));
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: wakeMessage.messageId,
          text: wakeMessage.text,
          notification: {
            ...wakeMessage.notification,
            source:
              wake.notification.source.kind === "monitor"
                ? {
                    kind: "monitor",
                    pullRequest: stamps[0]!,
                    ...(stamps.length > 1 ? { otherPullRequests: stamps.slice(1) } : {}),
                  }
                : wake.notification.source,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        events,
        effects,
      );
    },
  );

  const dispatchThreadMutation = Effect.fn("orchestrationV2.dispatch.threadMutation")(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      {
        readonly type:
          | "thread.archive"
          | "thread.unarchive"
          | "thread.settle"
          | "thread.unsettle"
          | "thread.snooze"
          | "thread.unsnooze"
          | "thread.auto-settle.set"
          | "thread.pin"
          | "thread.unpin"
          | "thread.pin.reorder"
          | "thread.tag.set"
          | "thread.group.set"
          | "thread.tool-overrides.set"
          | "thread.active.reorder"
          | "thread.mark-unread"
          | "thread.metadata.update"
          | "thread.workspace.move"
          | "thread.pull-request.link"
          | "thread.pull-request.unlink"
          | "thread.pull-request-link.sync"
          | "thread.issue.link"
          | "thread.issue.unlink"
          | "thread.pull-request.watch"
          | "thread.pull-request-watch.sync"
          | "thread.pull-request-watch.checks-reopen"
          | "thread.pull-request.sync"
          | "thread.title.regeneration.complete"
          | "thread.title.refresh"
          | "thread.runtime-mode.set"
          | "thread.interaction-mode.set"
          | "thread.model-selection.set"
          | "provider.switch";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    origin: "direct" | "side-chat" | "auto-settle" = "direct",
  ) {
    const thread = yield* projectionStore.getThread(command.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProjectionError({
            threadId: command.threadId,
            cause,
          }),
      ),
    );
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is deleted.`,
      });
    }
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      isProviderNativeSubagentThread(thread)
    ) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      (thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        thread.archivedAt !== null)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is settled or archived and cannot watch pull requests.`,
      });
    }
    // Child tasks report to their parent, which owns PR monitoring; child watches would cause unrelated wakes.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      thread.lineage.relationshipToParent === "subagent"
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is a subagent; its parent thread watches pull requests.`,
      });
    }
    // Agent watches use the latest executed run to catch calls racing Stop; users can still watch.
    if (
      command.type === "thread.pull-request.watch" &&
      command.watching &&
      command.link?.source === "agent"
    ) {
      const { runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"], {
          runStatuses: [],
          includeLatestExecutedRun: true,
        })
        .pipe(mapDispatchError(command));
      const latest = latestExecutedRun(runs);
      if (latest !== null && (yield* stopReachedRun(command, command.threadId, latest.id))) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} was stopped.`,
        });
      }
    }
    if (command.type === "thread.group.set") {
      // Older clients drop the icon, so the membership check reads only id and name.
      const sameGroup = (group: ThreadGroup | null | undefined) =>
        group?.id === thread.group?.id && group?.name === thread.group?.name;
      // Clients hide groups while the setting is off. This refuses one that still writes.
      if (!(yield* serverSettings.getSettings.pipe(Effect.orDie)).threadGroupsEnabled) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Thread groups is off on this machine. Turn it on in its Settings → Labs.",
        });
      }
      if (command.expectedGroup !== undefined && !sameGroup(command.expectedGroup)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread group changed. Review its membership and try again.",
        });
      }
      if (
        command.group?.icon?.kind === "monogram" &&
        countProjectMonogramGraphemes(command.group.icon.text, graphemeSegmenter()) > 2
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Group monograms must contain at most two characters.",
        });
      }
      if (sameThreadGroup(command.group, thread.group)) return false;
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedWorktreePath !== undefined &&
      command.expectedWorktreePath !== thread.worktreePath
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} worktree changed before the metadata update could be applied.`,
      });
    }
    if (
      command.type === "thread.metadata.update" &&
      command.expectedBranch !== undefined &&
      command.expectedBranch !== thread.branch
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} branch changed before the metadata update could be applied.`,
      });
    }
    if (command.type === "thread.metadata.update" && command.expectedEmpty === true) {
      const runCount = yield* projectionStore
        .getRunCount(command.threadId)
        .pipe(mapDispatchError(command));
      const messageCount = yield* projectionStore
        .getMessageCount(command.threadId)
        .pipe(mapDispatchError(command));
      if (messageCount > 0 || runCount > 0)
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is no longer empty.`,
        });
    }
    if (command.type === "thread.archive" && thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is already archived.`,
      });
    }
    const archive =
      command.type === "thread.archive"
        ? yield* loadProjectionForCommand(
            command,
            ["runs", "attempts", "nodes", "runtimeRequests", "subagents", "turnItems"],
            {
              archiveWorkOnly: true,
              omitSettledSubagents: true,
              runtimeRequestStatuses: ["pending"],
              turnItemTypes: ["command_execution", "approval_request", "user_input_request"],
              turnItemStatuses: ["pending", "running", "waiting"],
            },
          )
        : undefined;
    if (archive && hasRunningDelegatedTasks(archive.subagents)) {
      if (origin === "side-chat") return false;
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} has running delegated tasks. Wait for them or cancel them before archiving.`,
      });
    }
    if (command.type === "thread.unarchive" && thread.archivedAt === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not archived.`,
      });
    }
    if (
      (command.type === "thread.settle" ||
        command.type === "thread.unsettle" ||
        command.type === "thread.snooze" ||
        command.type === "thread.unsnooze" ||
        command.type === "thread.auto-settle.set" ||
        command.type === "thread.pin" ||
        command.type === "thread.unpin" ||
        command.type === "thread.pin.reorder" ||
        command.type === "thread.active.reorder" ||
        command.type === "thread.pull-request.sync") &&
      thread.archivedAt !== null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is archived.`,
      });
    }
    // Reject reorder after unpin so a raced request cannot restore a cleared pin.
    if (command.type === "thread.pin.reorder" && thread.pinnedAt == null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not pinned and cannot be reordered.`,
      });
    }
    if (
      command.type === "thread.active.reorder" &&
      (thread.pinnedAt != null || thread.settledOverride === "settled")
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not active and cannot be reordered.`,
      });
    }
    if (command.type === "thread.pull-request.sync") {
      const project = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      const currentSequence = yield* eventSink.latestSequence({ threadId: command.threadId }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.threadId,
              cause,
            }),
        ),
      );
      if (
        Option.isNone(project) ||
        project.value.deletedAt !== null ||
        project.value.workspaceRoot !== command.expected.workspaceRoot ||
        // A replacement rewrites pullRequests, which the expected fields do not capture.
        (command.linkedPullRequest !== undefined && currentSequence > command.snapshotSequence) ||
        thread.projectId !== command.projectId ||
        thread.branch !== command.expected.branch ||
        thread.worktreePath !== command.expected.worktreePath ||
        !threadPullRequestLinksEqual(
          thread.linkedPullRequest ?? null,
          command.expected.linkedPullRequest,
        ) ||
        !threadPullRequestLinksEqual(
          thread.branchPullRequest ?? null,
          command.expected.branchPullRequest,
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} changed before pull request discovery.`,
        });
      }
    }
    if (command.type === "thread.settle") {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "providerThreads", "turnItems"],
        {
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
        },
      );
      if (
        command.expectedLatestRunId !== undefined &&
        projection.runs.reduce<OrchestrationV2Run | undefined>(
          (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
          undefined,
        )?.id !== command.expectedLatestRunId
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread received another run before settlement.",
        });
      }
      const queuedMessages = yield* projectionStore
        .getMessagesById(
          command.threadId,
          projection.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        )
        .pipe(mapDispatchError(command));
      const automaticMessageIds = new Set(
        [...queuedMessages.values()]
          .filter(
            (message) =>
              message.role === "user" &&
              (message.createdBy !== "user" ||
                message.scheduledTaskId !== undefined ||
                message.notification !== undefined ||
                message.delegatedCompletion !== undefined),
          )
          .map((message) => message.id),
      );
      const automaticQueuedRuns = projection.runs.filter(
        (run) => run.status === "queued" && automaticMessageIds.has(run.userMessageId),
      );
      const runningRunExists = projection.runs.some((run) =>
        ["preparing", "starting", "running", "waiting"].includes(run.status),
      );
      const queuedMessageExists = projection.runs.some(
        (run) => run.status === "queued" && !automaticQueuedRuns.includes(run),
      );
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const blockingRequestExists = pendingRequests.some(
        (request) => request.kind !== "user_input" || request.responseCapability.type !== "message",
      );
      // Settling detaches the provider session, which ends the work running inside it. Hold for
      // the work auto-settle waits on. Delegated tasks run in their own thread and survive.
      const awaitedSessionWorkExists =
        !runningRunExists &&
        backgroundWorkHoldsCompletion(
          derivePendingBackgroundWork({
            latestRun: latestExecutedRun(projection.runs),
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems.filter(
              (item) => item.type !== "subagent" || item.origin !== "app_owned",
            ),
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
        );
      const blocker = blockingRequestExists
        ? "is waiting on an approval or question. Answer it before settling."
        : runningRunExists
          ? "is still running. Stop it before settling."
          : queuedMessageExists
            ? "has a queued message. Send it or remove it from the queue before settling."
            : awaitedSessionWorkExists
              ? "is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle."
              : null;
      if (blocker !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} ${blocker}`,
        });
      }

      for (const request of pendingRequests) {
        yield* dispatchRuntimeRequestRespond(
          {
            type: "runtime-request.respond",
            commandId: command.commandId,
            threadId: command.threadId,
            requestId: request.id,
            decision: "cancel",
          },
          events,
          effects,
        );
      }
      for (const run of automaticQueuedRuns) {
        yield* dispatchQueuedRunCancel(
          {
            type: "queued-run.cancel",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: run.id,
          },
          events,
          "cohort",
        );
      }
    }

    let workspaceChanged = false;
    if (command.type === "thread.workspace.move") {
      yield* refuseMovedThread(command, thread.handoff);
      const reject = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      if (
        thread.projectId !== command.expectedProjectId ||
        thread.worktreePath !== command.expectedWorktreePath
      ) {
        return yield* reject("The thread's workspace changed. Try again.");
      }
      if (thread.archivedAt !== null || thread.lineage.relationshipToParent === "subagent") {
        return yield* reject(
          "Only active threads outside a subagent session can change workspace.",
        );
      }
      if (thread.handoff?.state === "pending") {
        return yield* reject("Cancel the current machine move before changing workspace.");
      }
      const records = yield* loadProjectionForCommand(command, ["runs", "runtimeRequests"], {
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: [],
      });
      const blocker = yield* getWorkspaceMoveBlocker(records);
      if (blocker !== null) {
        return yield* reject(
          blocker === "unfinished-work"
            ? "Finish or stop the thread's current work before moving it."
            : "This thread is still saving a checkpoint. Try again after it finishes.",
        );
      }
      const target = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      if (
        Option.isNone(target) ||
        target.value.deletedAt !== null ||
        target.value.archivedAt != null
      ) {
        return yield* reject("The destination project is unavailable.");
      }
      const cwd = command.worktreePath ?? target.value.workspaceRoot;
      if (
        !(yield* fileSystem.stat(cwd).pipe(
          Effect.map((stat) => stat.type === "Directory"),
          Effect.orElseSucceed(() => false),
        ))
      ) {
        return yield* reject(`The destination directory is unavailable: ${cwd}`);
      }
      workspaceChanged =
        command.projectId !== thread.projectId || command.worktreePath !== thread.worktreePath;
    } else if (command.type === "thread.metadata.update") {
      workspaceChanged =
        command.worktreePath !== undefined && command.worktreePath !== thread.worktreePath;
    }
    // A repaired project folder keeps the thread's path fields, but live sessions still run in the old folder.
    const workspaceSessionsDetach = workspaceChanged || command.type === "thread.workspace.move";
    const toolOverridesChanged =
      command.type === "thread.tool-overrides.set" &&
      !threadToolOverridesEqual(command.toolOverrides, thread.toolOverrides);
    // Code mode's pool serves the user's MCP servers, so only a skill switch replaces the session.
    const skillOverridesChanged =
      toolOverridesChanged &&
      !threadSkillOverridesEqual(command.toolOverrides, thread.toolOverrides);
    const isRoutingOnlyModelSelectionCommand =
      command.type === "thread.model-selection.set" && command.keepModelSelection === true;
    const needsProviderState =
      skillOverridesChanged ||
      command.type === "thread.runtime-mode.set" ||
      (command.type === "thread.model-selection.set" && !isRoutingOnlyModelSelectionCommand) ||
      command.type === "provider.switch" ||
      command.type === "thread.archive" ||
      command.type === "thread.settle" ||
      workspaceSessionsDetach;
    const providerContext = needsProviderState
      ? yield* projectionStore
          .getThreadProviderContext(
            command.threadId,
            (command.type === "thread.model-selection.set" &&
              !isRoutingOnlyModelSelectionCommand) ||
              command.type === "provider.switch"
              ? command.modelSelection.instanceId
              : undefined,
          )
          .pipe(mapDispatchError(command))
      : null;
    let providerSwitchPlan = null;
    if (
      (command.type === "thread.model-selection.set" && !isRoutingOnlyModelSelectionCommand) ||
      command.type === "provider.switch"
    ) {
      yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: command.modelSelection.instanceId,
              cause,
            }),
        ),
      );
      const plan = yield* providerSwitchService
        .plan({
          projection: providerContext!,
          targetModelSelection: command.modelSelection,
        })
        .pipe(mapDispatchError(command));
      if (plan.instanceChanged || plan.releaseProviderSessionIds.length > 0) {
        const projection = yield* loadProjectionForCommand(command, ["runs"], {
          runStatuses: ["preparing", "starting", "running", "waiting"],
          turnItemTypes: [],
        });
        if (projection.runs.some(isActiveRun)) {
          return yield* new OrchestratorProviderSelectionBusyError({
            commandId: command.commandId,
            threadId: command.threadId,
          });
        }
      }
      providerSwitchPlan = plan;
    }

    // Archive and settle stop idle background work; serialized commands prevent starts racing detach.
    // Settlement rejects active or blocked runs.
    const detachSessionIds = new Set(
      command.type === "thread.archive" || command.type === "thread.settle"
        ? (providerContext?.providerSessions ?? []).map((session) => session.id)
        : workspaceSessionsDetach
          ? (providerContext?.providerSessions ?? []).map((session) => session.id)
          : command.type === "thread.runtime-mode.set"
            ? (providerContext?.providerSessions ?? [])
                .filter(
                  (session) => !session.capabilities.sessions.supportsRuntimeModeSwitchInSession,
                )
                .map((session) => session.id)
            : skillOverridesChanged
              ? (providerContext?.providerSessions ?? []).map((session) => session.id)
              : (providerSwitchPlan?.releaseProviderSessionIds ?? []),
    );
    const liveSessions = (providerContext?.providerSessions ?? []).filter(
      (session) =>
        detachSessionIds.has(session.id) &&
        session.status !== "stopped" &&
        session.status !== "error",
    );
    if (
      command.type !== "thread.archive" &&
      command.type !== "thread.settle" &&
      liveSessions.length > 0
    ) {
      // Detaching ends a started turn, which may never report completion. Only a workspace
      // handoff (compare-and-set or continuation) ends its own caller's turn on purpose.
      if (
        command.type === "thread.metadata.update" &&
        command.expectedWorktreePath === undefined &&
        command.continuation === undefined &&
        (yield* loadProjectionForCommand(command, ["runs"], {
          runStatuses: ["starting", "running"],
          turnItemTypes: [],
        })).runs.some((run) => run.status === "starting" || run.status === "running")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has an active turn. Stop the current turn to switch worktrees.`,
        });
      }
      // The provider context holds only the active and target provider threads; a session kept
      // busy by an earlier queued hand-off owns neither, so probe every thread of this one.
      const { providerThreads } = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerThreads"], {
          omitSettledSubagentRecords: true,
        })
        .pipe(mapDispatchError(command));
      for (const session of liveSessions) {
        if (yield* sessionHasBackgroundWork(session, providerThreads)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "The current session is still running background agents or commands, and this change would end them. Wait for them to finish, or press Stop, then try again.",
          });
        }
      }
    }

    const now = yield* DateTime.now;
    if (skillOverridesChanged) {
      const projection = yield* loadProjectionForCommand(command, ["runs", "runtimeRequests"], {
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: [],
      });
      // A session's tools are fixed when it opens, and replacing it would end the run.
      if (threadHasUnfinishedWork(projection)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Tools can change once the thread's current work finishes.",
        });
      }
    }
    if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests", "turnItems"],
        { turnItemTypes: ["error"] },
      );
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const failure = latestRootProviderFailure(run, projection.turnItems);
      const resetMs = Date.parse(command.limitRecovery.resetAt);
      if (command.limitRecovery.snooze === true && resetMs <= DateTime.toEpochMillis(now)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The reset time has passed. Retry the thread manually.",
        });
      }
      if (thread.settledOverride === "settled") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The thread is settled. Un-settle it to resume at the reset.",
        });
      }
      const normalizedFailureReset = normalizeLimitRecoveryReset(
        failure?.resetAt,
        run
          ? DateTime.toEpochMillis(run.completedAt ?? thread.updatedAt)
          : DateTime.toEpochMillis(now),
      );
      if (
        !Number.isFinite(resetMs) ||
        thread.archivedAt !== null ||
        run?.id !== command.limitRecovery.runId ||
        failure?.class !== "usage_limit" ||
        normalizedFailureReset?.resetIso !== command.limitRecovery.resetAt ||
        resetMs <= DateTime.toEpochMillis(run.completedAt ?? run.requestedAt) ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The provider limit changed before recovery could be configured.",
        });
      }
    }
    let restoredUnsettledAt: DateTime.Utc | null | undefined;
    if (command.type === "thread.unsettle" && command.restoreUnsettledAt !== undefined) {
      const parsed =
        command.restoreUnsettledAt === null
          ? Option.some(null)
          : DateTime.make(command.restoreUnsettledAt);
      if (Option.isNone(parsed)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} unsettle anchor ${command.restoreUnsettledAt} is not a valid time.`,
        });
      }
      restoredUnsettledAt = parsed.value;
    }
    let snoozedUntil: DateTime.Utc | null = null;
    if (command.type === "thread.snooze") {
      const projection = yield* loadProjectionForCommand(command, ["runs", "runtimeRequests"], {
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: [],
      });
      const parsedSnoozedUntil = DateTime.make(command.snoozedUntil);
      if (
        Option.isNone(parsedSnoozedUntil) ||
        DateTime.toEpochMillis(parsedSnoozedUntil.value) <= DateTime.toEpochMillis(now)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} snooze wake time ${command.snoozedUntil} is not in the future.`,
        });
      }
      const blocker = yield* snoozeBlocker(command, projection);
      if (blocker !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} ${blocker} and cannot be snoozed.`,
        });
      }
      snoozedUntil = parsedSnoozedUntil.value;
    }
    let groupSnoozedUntil: DateTime.Utc | null = null;
    if (
      command.type === "thread.group.set" &&
      command.group !== null &&
      command.group.id !== thread.group?.id &&
      thread.archivedAt === null &&
      thread.pinnedAt == null &&
      thread.settledOverride !== "settled" &&
      thread.settledAt === null &&
      (thread.snoozedUntil == null || DateTime.isLessThanOrEqualTo(thread.snoozedUntil, now))
    ) {
      // Only listed members count: older subagents still carry their parent's group, and
      // nothing snoozes them, a side chat or a workflow step.
      const members = (yield* projectionStore
        .getShellSnapshot({ location: "active", unsettledOnly: true, groupId: command.group.id })
        .pipe(mapDispatchError(command))).threads.filter((member) =>
        isListedThreadLineage(member.lineage),
      );
      const nowMs = DateTime.toEpochMillis(now);
      // As the client shows it: a wait marked for the user after the snooze wakes the member.
      const asleep = (member: (typeof members)[number]) =>
        isSnoozed(member, nowMs) &&
        !(member.pendingBackgroundTasks ?? []).some(
          (task) =>
            task.needsUserAction === true &&
            (member.snoozedAt == null ||
              task.needsUserActionAt === undefined ||
              DateTime.toEpochMillis(member.snoozedAt) < Date.parse(task.needsUserActionAt)),
        );
      if (members.length > 0 && members.every(asleep)) {
        const projection = yield* loadProjectionForCommand(command, ["runs", "runtimeRequests"], {
          turnItemTypes: [],
        });
        const shell = yield* projectionStore
          .getThreadShell(command.threadId)
          .pipe(mapDispatchError(command));
        // Unlike a snooze the user picks, a join never hides a card or a failure.
        const needsUser =
          shell === null ||
          shell.pendingRuntimeRequest !== null ||
          backgroundWorkNeedsUserAction(shell.pendingBackgroundTasks ?? []) ||
          shell.status === "failed";
        if (!needsUser && (yield* snoozeBlocker(command, projection)) === null) {
          groupSnoozedUntil = members.reduce(
            (latest, member) => DateTime.max(latest, member.snoozedUntil!),
            members[0]!.snoozedUntil!,
          );
        }
      }
    }
    let markUnreadVisitedAt: DateTime.Utc | null = null;
    if (command.type === "thread.mark-unread") {
      const shell = yield* projectionStore
        .getThreadShell(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const latestRunCompletedAt = shell?.latestRunCompletedAt ?? null;
      if (latestRunCompletedAt === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has no completed run to mark unread.`,
        });
      }
      markUnreadVisitedAt = DateTime.subtract(latestRunCompletedAt, { milliseconds: 1 });
    }
    const updatedThread: OrchestrationV2AppThread = (() => {
      switch (command.type) {
        case "thread.archive":
          return {
            ...thread,
            archivedAt: now,
            titleRegeneration: null,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            updatedAt: now,
          };
        case "thread.unarchive":
          return { ...thread, archivedAt: null, updatedAt: now };
        case "thread.settle": {
          const wasPinned = thread.pinnedAt != null;
          const alreadySettled =
            thread.settledOverride === "settled" && thread.settledAt !== null && !wasPinned;
          return {
            ...thread,
            settledOverride: "settled",
            settledAt: alreadySettled ? thread.settledAt : (command.settledAt ?? now),
            // Settled threads refuse recovery, so an armed resume would stay hidden until un-settled.
            limitRecovery: thread.limitRecovery
              ? { ...thread.limitRecovery, autoResume: false, snooze: false }
              : thread.limitRecovery,
            pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
            // A settled group origin keeps anchoring its group by its reopen time, unless a later
            // drag placed it instead: then the reopen time would lift the group above that drop.
            unsettledAt: thread.activeOrderKey == null ? (thread.unsettledAt ?? null) : null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            activeOrderAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt:
              alreadySettled && thread.snoozedUntil == null && thread.snoozedAt == null
                ? thread.updatedAt
                : now,
          };
        }
        case "thread.unsettle": {
          const alreadyPinnedActive = thread.settledOverride === "active";
          return {
            ...thread,
            settledOverride: "active",
            settledAt: null,
            unsettledAt: alreadyPinnedActive
              ? (thread.unsettledAt ?? null)
              : restoredUnsettledAt === undefined
                ? now
                : restoredUnsettledAt,
            updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
          };
        }
        case "thread.snooze": {
          // Re-snoozing acknowledges the latest wake even at the same time; commandId deduplicates retries.
          return {
            ...thread,
            snoozedUntil,
            limitRecovery: thread.limitRecovery ? { ...thread.limitRecovery, snooze: false } : null,
            snoozedAt: now,
            updatedAt: now,
          };
        }
        case "thread.unsnooze": {
          const alreadyAwake = thread.snoozedUntil == null;
          return {
            ...thread,
            snoozedUntil: null,
            snoozedAt: null,
            lastSnoozeWakeAt: alreadyAwake ? thread.lastSnoozeWakeAt : now,
            updatedAt: alreadyAwake ? thread.updatedAt : now,
          };
        }
        case "thread.auto-settle.set": {
          const unchanged = command.enabled === (thread.autoSettleDisabledAt == null);
          return {
            ...thread,
            autoSettleDisabledAt: command.enabled ? null : (thread.autoSettleDisabledAt ?? now),
            updatedAt: unchanged ? thread.updatedAt : now,
          };
        }
        case "thread.pin": {
          const alreadyPinned = thread.pinnedAt != null;
          const promotes = thread.settledOverride === "settled" || thread.snoozedUntil != null;
          return {
            ...thread,
            pinnedAt: alreadyPinned ? thread.pinnedAt : now,
            ...(alreadyPinned || command.orderKey === undefined
              ? {}
              : { pinOrderKey: command.orderKey }),
            settledOverride:
              thread.settledOverride === "settled" ? "active" : thread.settledOverride,
            settledAt: thread.settledOverride === "settled" ? null : thread.settledAt,
            ...(thread.settledOverride === "settled" ? { unsettledAt: now } : {}),
            snoozedUntil: null,
            snoozedAt: null,
            lastSnoozeWakeAt: thread.snoozedUntil == null ? thread.lastSnoozeWakeAt : now,
            updatedAt: alreadyPinned && !promotes ? thread.updatedAt : now,
          };
        }
        case "thread.unpin": {
          const alreadyUnpinned = thread.pinnedAt == null;
          return {
            ...thread,
            pinnedAt: null,
            pinOrderKey: null,
            updatedAt: alreadyUnpinned ? thread.updatedAt : now,
          };
        }
        case "thread.pin.reorder": {
          const keyUnchanged = thread.pinOrderKey === command.orderKey;
          return {
            ...thread,
            pinOrderKey: command.orderKey,
            updatedAt: keyUnchanged ? thread.updatedAt : now,
          };
        }
        case "thread.active.reorder": {
          return {
            ...thread,
            activeOrderKey: command.orderKey,
            activeOrderAt: now,
            updatedAt: thread.updatedAt,
          };
        }
        case "thread.tool-overrides.set":
          return { ...thread, toolOverrides: command.toolOverrides };
        case "thread.group.set":
          return groupSnoozedUntil === null
            ? { ...thread, group: command.group }
            : {
                ...thread,
                group: command.group,
                snoozedUntil: groupSnoozedUntil,
                limitRecovery: thread.limitRecovery
                  ? { ...thread.limitRecovery, snooze: false }
                  : null,
                snoozedAt: now,
                updatedAt: now,
              };
        case "thread.tag.set": {
          const current = thread.tags ?? [];
          return {
            ...thread,
            tags: command.tagged
              ? current.includes(command.tag)
                ? current
                : [...current, command.tag]
              : current.filter((tag) => tag !== command.tag),
          };
        }
        case "thread.mark-unread": {
          // Retire the wake before rewinding the visit, preserving its settlement timer.
          const snoozeExpired =
            thread.snoozedUntil != null &&
            DateTime.toEpochMillis(thread.snoozedUntil) <= DateTime.toEpochMillis(now);
          return {
            ...thread,
            lastVisitedAt: markUnreadVisitedAt,
            ...(snoozeExpired
              ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: thread.snoozedUntil }
              : {}),
          };
        }
        case "thread.workspace.move":
          return {
            ...thread,
            projectId: command.projectId,
            worktreePath: command.worktreePath,
            ...(workspaceChanged ? { branch: null, branchPullRequest: null, updatedAt: now } : {}),
          };
        case "thread.metadata.update": {
          const previousRecovery =
            thread.limitRecovery?.runId === command.limitRecovery?.runId &&
            thread.limitRecovery?.resetAt === command.limitRecovery?.resetAt
              ? thread.limitRecovery
              : null;
          const limitRecovery =
            command.limitRecovery === undefined
              ? thread.limitRecovery
              : command.limitRecovery === null
                ? null
                : {
                    ...command.limitRecovery,
                    autoResume:
                      command.limitRecovery.autoResume ?? previousRecovery?.autoResume ?? false,
                    snooze: command.limitRecovery.snooze ?? previousRecovery?.snooze ?? false,
                    requestId: command.commandId,
                  };
          return {
            ...thread,
            ...(command.title === undefined ? {} : { title: command.title, titleRenamed: true }),
            ...(command.limitRecovery === undefined ? {} : { limitRecovery }),
            ...(command.limitRecovery !== undefined &&
            limitRecovery?.snooze === true &&
            Date.parse(limitRecovery.resetAt) > DateTime.toEpochMillis(now)
              ? {
                  snoozedUntil: DateTime.makeUnsafe(limitRecovery.resetAt),
                  // Recovery updates acknowledge the same stopped run; their timestamps must not trigger fresh failure wakes.
                  snoozedAt: now,
                }
              : command.limitRecovery !== undefined &&
                  thread.limitRecovery?.snooze &&
                  thread.snoozedUntil != null &&
                  DateTime.toEpochMillis(thread.snoozedUntil) ===
                    Date.parse(thread.limitRecovery.resetAt)
                ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: now }
                : {}),
            ...(command.branch === undefined ? {} : { branch: command.branch }),
            ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
            ...(command.linkedPullRequest === undefined
              ? {}
              : {
                  linkedPullRequest: command.linkedPullRequest,
                  pullRequests: [
                    ...threadPullRequestsOf(thread).filter(
                      (link) =>
                        !(
                          thread.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(thread.linkedPullRequest),
                          )
                        ) &&
                        !(
                          command.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(command.linkedPullRequest),
                          )
                        ),
                    ),
                    ...(command.linkedPullRequest
                      ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                      : []),
                  ],
                }),
            ...(command.regenerateTitle === true
              ? { titleRegeneration: { requestId: command.commandId, startedAt: now } }
              : command.regenerateTitle === false || command.title !== undefined
                ? { titleRegeneration: null }
                : {}),
            ...(command.title === undefined ? {} : { generatedTitle: null }),
            updatedAt: now,
          };
        }
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request-link.sync": {
          // A sync's url is the host's address for the link it names, not part of that key.
          const key = normalizeThreadPullRequestKey(
            command.type === "thread.pull-request-link.sync"
              ? { host: command.host, repository: command.repository, number: command.number }
              : command,
          );
          const links = threadPullRequestsOf(thread);
          const existing = links.find((link) => threadPullRequestKeysEqual(link, key));
          let pullRequests = links;
          if (command.type === "thread.pull-request.link") {
            const undismisses =
              existing?.source === "stack-dismissed" &&
              command.source !== "stack" &&
              command.source !== "stack-dismissed";
            if (existing && !undismisses) return thread;
            // A synced link carries the host's URL, whose path can give another key for the
            // same pull request (a forge served under a subpath).
            const url = canonicalizeGitCafePullRequestUrl(command.url);
            if (
              !existing &&
              links.some((link) => link.source !== "stack-dismissed" && link.url === url)
            )
              return thread;
            const link = existing
              ? {
                  ...existing,
                  source: command.source,
                  url,
                  ...(command.repositoryWebUrl !== undefined && {
                    repositoryWebUrl: command.repositoryWebUrl,
                  }),
                }
              : {
                  ...key,
                  url,
                  ...(command.repositoryWebUrl !== undefined && {
                    repositoryWebUrl: command.repositoryWebUrl,
                  }),
                  source: command.source,
                  linkedAt: DateTime.formatIso(now),
                  snapshot: null,
                  stack: null,
                };
            const branch = thread.branchPullRequest;
            const branchKey = branch ? legacyThreadPullRequestKey(branch) : null;
            // A link hides the branch pull request, so the first one keeps it: always when the
            // user links, and for one opened here when it is in another repository, such as a
            // tracked one.
            const keepsBranchPullRequest =
              command.source === "manual" ||
              (command.source === "created" &&
                branchKey !== null &&
                (branchKey.host !== key.host || branchKey.repository !== key.repository));
            pullRequests = [
              ...(keepsBranchPullRequest &&
              branch &&
              branchKey &&
              visibleThreadPullRequests(links).length === 0 &&
              !threadPullRequestKeysEqual(branchKey, key) &&
              !links.some((entry) => threadPullRequestKeysEqual(entry, branchKey))
                ? [
                    {
                      ...branchKey,
                      url: canonicalizeGitCafePullRequestUrl(branch.url),
                      source: "manual" as const,
                      linkedAt: DateTime.formatIso(now),
                      snapshot: null,
                      stack: null,
                    },
                  ]
                : []),
              ...links.filter((entry) => !threadPullRequestKeysEqual(entry, key)),
              link,
            ];
          } else if (command.type === "thread.pull-request.unlink") {
            if (!existing) return thread;
            // Clients show the branch's pull request when nothing is linked, so it needs a
            // tombstone too, or unlinking it brings it straight back.
            const isBranchPullRequest =
              thread.branchPullRequest != null &&
              threadPullRequestKeysEqual(legacyThreadPullRequestKey(thread.branchPullRequest), key);
            const keepsTombstone =
              isBranchPullRequest ||
              existing.source === "stack" ||
              existing.stack !== null ||
              links.some(
                (link) =>
                  link.source === "stack-dismissed" && threadPullRequestKeysEqual(link, key),
              ) ||
              links.some(
                (link) =>
                  normalizeThreadPullRequestKey(link).host === key.host &&
                  normalizeThreadPullRequestKey(link).repository === key.repository &&
                  link.stack?.layers.some((layer) => layer.number === key.number),
              );
            const folded = foldDuplicatesInto(existing, links);
            pullRequests = folded.links.flatMap((link) =>
              link !== folded.existing
                ? [link]
                : keepsTombstone
                  ? [
                      {
                        ...withPullRequestWatch(link, undefined),
                        source: "stack-dismissed" as const,
                      },
                    ]
                  : [],
            );
          } else {
            if (!existing) return thread;
            const folded = foldDuplicatesInto(existing, links);
            pullRequests = folded.links.map((link) =>
              link === folded.existing
                ? {
                    ...link,
                    // An older spelling of the key (a Source companion) takes the canonical one.
                    host: key.host,
                    repository: key.repository,
                    ...(command.url !== undefined && {
                      url: canonicalizeGitCafePullRequestUrl(command.url),
                    }),
                    snapshot: command.snapshot,
                    stack: command.stack,
                  }
                : link,
            );
          }
          return {
            ...thread,
            pullRequests,
            linkedPullRequest:
              thread.linkedPullRequest &&
              pullRequests.some(
                (link) =>
                  link.source !== "stack-dismissed" &&
                  threadPullRequestKeysEqual(
                    link,
                    legacyThreadPullRequestKey(thread.linkedPullRequest!),
                  ),
              )
                ? thread.linkedPullRequest
                : null,
            updatedAt: command.type === "thread.pull-request-link.sync" ? thread.updatedAt : now,
          };
        }
        case "thread.issue.link":
        case "thread.issue.unlink": {
          const links = thread.issues ?? [];
          const existing = links.find((link) => threadIssueKeysEqual(link, command));
          if (command.type === "thread.issue.unlink") {
            if (!existing) return thread;
            return {
              ...thread,
              issues: links.filter((link) => !threadIssueKeysEqual(link, command)),
              updatedAt: now,
            };
          }
          if (existing) return thread;
          return {
            ...thread,
            issues: [
              ...links,
              {
                tracker: command.tracker,
                host: command.host.trim().toLowerCase(),
                scope: command.scope.trim(),
                key: command.key.trim(),
                ...(command.workspace === undefined
                  ? {}
                  : { workspace: command.workspace.trim().toLowerCase() }),
                projectId: command.projectId,
                url: command.url,
                displayKey: command.displayKey,
                title: command.title,
                source: command.source,
                linkedAt: DateTime.formatIso(now),
              },
            ],
            updatedAt: now,
          };
        }
        case "thread.pull-request-watch.checks-reopen": {
          const linked = threadPullRequestsOf(thread);
          const pushedAt = command.afterPush ? DateTime.formatIso(now) : undefined;
          let changed = false;
          const pullRequests = linked.map((link) => {
            if (!link.watch || (!command.afterPush && link.watch.checksPending === undefined)) {
              return link;
            }
            changed = true;
            return { ...link, watch: withoutChecksAnswer(link.watch, pushedAt) };
          });
          return changed ? { ...thread, pullRequests } : thread;
        }
        case "thread.pull-request.watch":
        case "thread.pull-request-watch.sync": {
          const key = normalizeThreadPullRequestKey(command);
          const startedAt = DateTime.formatIso(now);
          const linked = threadPullRequestsOf(thread);
          const visible = (link: ThreadPullRequestLink) =>
            link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key);
          const dismissed = linked.find((link) => threadPullRequestKeysEqual(link, key));
          const current = linked.find(visible);
          if (
            command.type === "thread.pull-request.watch" &&
            command.watching &&
            command.expectedEndedWatch !== undefined &&
            current !== undefined &&
            current.watch === undefined &&
            (current.endedWatch?.startedAt ?? null) !== command.expectedEndedWatch
          ) {
            return thread;
          }
          const links =
            command.type === "thread.pull-request.watch" &&
            command.watching &&
            command.link !== undefined &&
            !linked.some(visible)
              ? [
                  ...linked.filter((link) => !threadPullRequestKeysEqual(link, key)),
                  {
                    ...key,
                    url: canonicalizeGitCafePullRequestUrl(command.link.url),
                    ...((command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl) !==
                      undefined && {
                      repositoryWebUrl:
                        command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl,
                    }),
                    source: command.link.source,
                    linkedAt: startedAt,
                    snapshot: null,
                    stack: null,
                    ...(dismissed?.endedWatch && { endedWatch: dismissed.endedWatch }),
                  },
                ]
              : linked;
          const existing = links.find(visible);
          if (existing === undefined) return thread;
          const ended = existing.endedWatch;
          // The caller read CI passing on a head the last watch never saw, so its checks start
          // from that read: its pass is not news, though a failure or a conflict still is.
          const readHead =
            command.type === "thread.pull-request.watch" &&
            command.checksPassed === true &&
            command.headSha !== undefined &&
            ended?.headSha != null &&
            command.headSha !== ended.headSha
              ? command.headSha
              : undefined;
          const lastWatch = readHead === undefined ? ended : undefined;
          const startReadPassed =
            command.type === "thread.pull-request.watch" && command.checksPassed === true;
          // The caller read every check passing, so the last watch's check news is history. A run
          // awaiting approval can be missing from that read, so it holds its news.
          const passedSinceLastWatch =
            startReadPassed &&
            lastWatch !== undefined &&
            (lastWatch.awaitingApproval?.length ?? 0) === 0;
          const watch =
            command.type === "thread.pull-request-watch.sync"
              ? existing.watch?.startedAt === command.startedAt
                ? syncedPullRequestWatch(existing.watch, command)
                : existing.watch
              : !command.watching
                ? undefined
                : withUntil(
                    existing.watch ?? {
                      startedAt,
                      // The head the caller read CI on: a push before the first read is news.
                      headSha: command.headSha ?? null,
                      failedChecks: [],
                      passed: false,
                      passedChecks: [],
                      conflicting: false,
                      // Watching again must not repeat check or conflict news the last watch told.
                      ...((readHead !== undefined || (ended === undefined && startReadPassed)) && {
                        passed: true,
                      }),
                      ...(lastWatch && {
                        headSha: lastWatch.headSha ?? command.headSha ?? null,
                        // A fresh read found CI passing, or running with nothing failing, so the
                        // failures the last watch told are history: a rerun failing is news.
                        failedChecks:
                          startReadPassed ||
                          (command.type === "thread.pull-request.watch" &&
                            command.checksPending === true)
                            ? []
                            : lastWatch.failedChecks,
                        passed: passedSinceLastWatch || lastWatch.passed,
                        passedChecks: passedSinceLastWatch ? [] : lastWatch.passedChecks,
                        conflicting: lastWatch.conflicting,
                        rebaseRequired: lastWatch.rebaseRequired,
                      }),
                      // A passing start read is a complete check baseline; a conflict one stays.
                      awaitingBaseline: !ended
                        ? "all"
                        : startReadPassed && lastWatch?.awaitingBaseline === "checks"
                          ? undefined
                          : lastWatch?.awaitingBaseline,
                      ...(!passedSinceLastWatch &&
                        lastWatch?.owedChecks !== undefined && {
                          owedChecks: lastWatch.owedChecks,
                        }),
                      ...(!passedSinceLastWatch &&
                        lastWatch?.awaitingApproval !== undefined && {
                          awaitingApproval: lastWatch.awaitingApproval,
                        }),
                      ...(!passedSinceLastWatch &&
                        lastWatch?.approvalAnnounced !== undefined && {
                          approvalAnnounced: lastWatch.approvalAnnounced,
                        }),
                      // CI pending with no failure yet at the start may fail before the first
                      // read. A caller's fresh read beats the link's last sync; a finished-checks
                      // answer kept from the last watch may be an older head's.
                      ...((command.type === "thread.pull-request.watch" &&
                      command.checksPending !== undefined
                        ? command.checksPending
                        : existing.snapshot?.checksState === "pending" ||
                          lastWatch?.checksPending === true) && { checksPending: true }),
                      ...(!passedSinceLastWatch &&
                        lastWatch?.checksAwaitedSince !== undefined && {
                          checksAwaitedSince: lastWatch.checksAwaitedSince,
                        }),
                      remarksThrough: startedAt,
                      remarkIds: [],
                      wakes: 0,
                    },
                    command.until,
                  );
          if (watch === existing.watch && links === linked) return thread;
          const final =
            command.type === "thread.pull-request-watch.sync" && watch === undefined
              ? command.endedWatch
              : undefined;
          return {
            ...thread,
            pullRequests: links.map((link) =>
              link === existing
                ? withPullRequestWatch(final ? { ...link, watch: final } : link, watch)
                : link,
            ),
            updatedAt: command.type === "thread.pull-request.watch" ? now : thread.updatedAt,
          };
        }
        case "thread.pull-request.sync":
          return {
            ...thread,
            branchPullRequest: command.branchPullRequest,
            ...(command.linkedPullRequest === undefined
              ? {}
              : {
                  linkedPullRequest: command.linkedPullRequest,
                  pullRequests: [
                    ...threadPullRequestsOf(thread).filter(
                      (link) =>
                        !(
                          thread.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(thread.linkedPullRequest),
                          )
                        ) &&
                        !(
                          command.linkedPullRequest &&
                          threadPullRequestKeysEqual(
                            link,
                            legacyThreadPullRequestKey(command.linkedPullRequest),
                          )
                        ),
                    ),
                    ...(command.linkedPullRequest
                      ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                      : []),
                  ],
                }),
            updatedAt: thread.updatedAt,
          };
        case "thread.title.refresh":
          return canRefreshGeneratedTitle(thread)
            ? {
                ...thread,
                titleRegeneration: { requestId: command.commandId, startedAt: now },
                // Covered from the start, so a generation that fails waits for the thread to grow.
                generatedTitle: {
                  needsRefinement: thread.generatedTitle.needsRefinement,
                  refinements:
                    thread.generatedTitle.refinements +
                    (thread.generatedTitle.needsRefinement ? 1 : 0),
                  coveredAt: now,
                },
                updatedAt: now,
              }
            : thread;
        case "thread.title.regeneration.complete":
          return thread.titleRegeneration?.requestId === command.requestId
            ? {
                ...thread,
                ...(command.title === undefined ? {} : { title: command.title }),
                // A generated title, even one equal to the rename, takes the title back from the user;
                // a no-op attempt settles an unrenamed seed without clearing a user rename.
                ...(thread.titleRenamed === true &&
                command.title === undefined &&
                command.generated === undefined
                  ? {}
                  : { titleRenamed: false }),
                ...(command.generated === undefined
                  ? {}
                  : {
                      generatedTitle: {
                        needsRefinement: command.generated.needsRefinement,
                        refinements: thread.generatedTitle?.refinements ?? 0,
                        coveredAt: command.generated.readWholeThread
                          ? thread.titleRegeneration.startedAt
                          : null,
                      },
                    }),
                ...(command.outcome === undefined
                  ? {}
                  : {
                      lastTitleRegeneration: {
                        ...command.outcome,
                        requestId: command.requestId,
                        completedAt: now,
                      },
                    }),
                titleRegeneration: null,
                updatedAt: now,
              }
            : thread;
        case "thread.runtime-mode.set":
          return { ...thread, runtimeMode: command.runtimeMode, updatedAt: now };
        case "thread.interaction-mode.set":
          return { ...thread, interactionMode: command.interactionMode, updatedAt: now };
        case "thread.model-selection.set":
        case "provider.switch": {
          if (isRoutingOnlyModelSelectionCommand) {
            return {
              ...thread,
              ...(command.accountRouting === undefined
                ? {}
                : { accountRouting: command.accountRouting }),
              updatedAt: now,
            };
          }
          const nextAccountRouting = resolveNextAccountRouting(
            thread.accountRouting,
            command.accountRouting,
            thread.providerInstanceId,
            command.modelSelection.instanceId,
          );
          return {
            ...thread,
            providerInstanceId: command.modelSelection.instanceId,
            modelSelection: command.modelSelection,
            ...(nextAccountRouting === undefined ? {} : { accountRouting: nextAccountRouting }),
            updatedAt: now,
          };
        }
      }
    })();
    if (command.type === "thread.title.refresh" && updatedThread === thread) return false;
    if (command.type === "thread.pull-request-watch.checks-reopen") {
      if (updatedThread === thread) return false;
      yield* emit(
        events,
        command,
      )({
        type: "thread.pull-request-synced",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: updatedThread,
      });
      return true;
    }
    if (
      command.type === "thread.pull-request-link.sync" ||
      command.type === "thread.pull-request-watch.sync"
    ) {
      if (updatedThread === thread) return false;
      const link = threadPullRequestsOf(updatedThread).find((candidate) =>
        threadPullRequestKeysEqual(candidate, {
          host: command.host,
          repository: command.repository,
          number: command.number,
        }),
      );
      if (link === undefined) return false;
      yield* emit(
        events,
        command,
      )({
        type: "thread.pull-request-link-updated",
        threadId: command.threadId,
        providerInstanceId: updatedThread.providerInstanceId,
        occurredAt: now,
        payload: link,
      });
      return true;
    }
    const eventType = (() => {
      switch (command.type) {
        case "thread.archive":
          return "thread.archived" as const;
        case "thread.unarchive":
          return "thread.unarchived" as const;
        case "thread.settle":
          return "thread.settled" as const;
        case "thread.unsettle":
          return "thread.unsettled" as const;
        case "thread.snooze":
          return "thread.snoozed" as const;
        case "thread.unsnooze":
          return "thread.unsnoozed" as const;
        case "thread.auto-settle.set":
          return "thread.auto-settle-set" as const;
        case "thread.pin":
          return "thread.pinned" as const;
        case "thread.unpin":
          return "thread.unpinned" as const;
        case "thread.pin.reorder":
          return "thread.pin-reordered" as const;
        case "thread.active.reorder":
          return "thread.active-reordered" as const;
        case "thread.tag.set":
          return "thread.tags-updated" as const;
        // Like a tag, a group is organization and not activity. Older clients decode this event.
        case "thread.group.set":
          return "thread.tags-updated" as const;
        case "thread.tool-overrides.set":
          return "thread.tool-overrides-updated" as const;
        case "thread.mark-unread":
          return "thread.marked-unread" as const;
        case "thread.workspace.move":
        case "thread.metadata.update":
        case "thread.title.regeneration.complete":
        case "thread.title.refresh":
          return "thread.metadata-updated" as const;
        case "thread.pull-request.link":
        case "thread.pull-request.unlink":
        case "thread.pull-request.watch":
        case "thread.pull-request.sync":
          return "thread.pull-request-synced" as const;
        case "thread.issue.link":
        case "thread.issue.unlink":
          return "thread.issue-synced" as const;
        case "thread.runtime-mode.set":
          return "thread.runtime-mode-updated" as const;
        case "thread.interaction-mode.set":
          return "thread.interaction-mode-updated" as const;
        case "thread.model-selection.set":
          return isRoutingOnlyModelSelectionCommand ||
            thread.providerInstanceId === command.modelSelection.instanceId
            ? ("thread.model-selection-updated" as const)
            : ("thread.provider-switched" as const);
        case "provider.switch":
          return "thread.provider-switched" as const;
      }
    })();
    yield* emit(
      events,
      command,
    )({
      type: eventType,
      threadId: command.threadId,
      providerInstanceId: updatedThread.providerInstanceId,
      occurredAt: now,
      payload: updatedThread,
    });

    if (
      command.type === "thread.model-selection.set" &&
      providerSwitchPlan !== null &&
      !providerSwitchPlan.instanceChanged &&
      providerSwitchPlan.releaseProviderSessionIds.length === 0
    ) {
      const { providerThread, providerTurn } = yield* projectionStore
        .getRunningTurnContext(command.threadId)
        .pipe(mapDispatchError(command));
      const providerSessionId = providerThread?.providerSessionId;
      if (providerThread !== undefined && providerTurn !== undefined && providerSessionId) {
        const session = yield* providerSessions.get(providerSessionId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause,
              }),
          ),
        );
        if (Option.isSome(session) && session.value.applyModelSelection !== undefined) {
          yield* Ref.update(effects, (existing) => [
            ...existing,
            {
              id: `effect:${command.commandId}:provider-session.apply-model-selection`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-session.apply-model-selection",
                providerSessionId,
                providerThreadId: providerThread.id,
                modelSelection: command.modelSelection,
              },
            } satisfies PendingOrchestrationEffectV2,
          ]);
        }
      }
    }

    // Queued even while no session is live: it runs after any in-flight turn start publishes one.
    if (
      (command.type === "thread.metadata.update" ||
        command.type === "thread.title.regeneration.complete") &&
      updatedThread.title !== thread.title
    ) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.apply-thread-title`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-session.apply-thread-title", title: updatedThread.title },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }

    if (command.type === "thread.metadata.update" && command.regenerateTitle === true) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "regenerate",
        }),
      ]);
    }
    if (command.type === "thread.title.refresh") {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "refresh",
        }),
      ]);
    }

    if (command.type === "thread.archive" && archive) {
      const emitEvent = emit(events, command);
      const runsToCancel = archive.runs.filter(
        (run) => run.status === "queued" || run.status === "preparing",
      );
      const cancelledRuns = new Map<RunId, OrchestrationV2Run>();
      for (const run of runsToCancel) {
        const cancelled = {
          ...run,
          status: "cancelled" as const,
          queuePosition: null,
          completedAt: now,
        };
        cancelledRuns.set(run.id, cancelled);
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: cancelled,
        });
      }
      for (const run of runsToCancel) {
        if (run.status !== "preparing") continue;
        const preparationItem = archive.turnItems.find(
          (item) =>
            item.runId === run.id &&
            item.type === "command_execution" &&
            item.input === WORKSPACE_PREPARATION_INPUT &&
            item.status === "running",
        );
        if (preparationItem === undefined) continue;
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: preparationItem.nodeId ?? undefined,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...preparationItem,
            status: "cancelled",
            title: "Workspace preparation cancelled",
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      for (const attempt of archive.attempts) {
        const run = cancelledRuns.get(attempt.runId);
        if (run === undefined || (attempt.status !== "pending" && attempt.status !== "running"))
          continue;
        yield* emitEvent({
          type: "run-attempt.updated",
          threadId: command.threadId,
          runId: attempt.runId,
          nodeId: attempt.rootNodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...attempt, status: "cancelled", completedAt: now },
        });
      }
      for (const node of archive.nodes) {
        const run = node.runId === null ? undefined : cancelledRuns.get(node.runId);
        if (run === undefined || !isOrchestrationV2WorkActive(node.status)) continue;
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: node.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...node, status: "cancelled", completedAt: now },
        });
      }
      const pendingRequests = archive.runtimeRequests;
      if (pendingRequests.length > 0) {
        const pendingRequestIds = new Set(pendingRequests.map((request) => request.id));
        const pendingRequestNodeIds = new Set(pendingRequests.map((request) => request.nodeId));
        for (const request of pendingRequests) {
          yield* emitEvent({
            type: "runtime-request.updated",
            threadId: command.threadId,
            nodeId: request.nodeId,
            occurredAt: now,
            payload: {
              ...request,
              status: "cancelled",
              responseCapability: { type: "not_resumable", reason: "The thread was archived." },
              resolvedAt: now,
            },
          });
        }
        for (const node of archive.nodes.filter(
          (candidate) =>
            pendingRequestNodeIds.has(candidate.id) &&
            (candidate.runId === null || !cancelledRuns.has(candidate.runId)) &&
            isOrchestrationV2WorkActive(candidate.status),
        )) {
          yield* emitEvent({
            type: "node.updated",
            threadId: command.threadId,
            ...(node.runId === null ? {} : { runId: node.runId }),
            nodeId: node.id,
            occurredAt: now,
            payload: { ...node, status: "cancelled", completedAt: now },
          });
        }
        for (const item of archive.turnItems) {
          if (
            (item.type !== "approval_request" && item.type !== "user_input_request") ||
            !pendingRequestIds.has(item.requestId) ||
            !["pending", "running", "waiting"].includes(item.status)
          ) {
            continue;
          }
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            occurredAt: now,
            payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
          });
        }
      }
      // Disposal emits whole runs. Reuse the cancellations so it cannot put a run back in the queue.
      const { runs } = yield* holdRunAwaitingCapture({ runs: archive.runs });
      yield* disposeAllDelegatedCompletionCohorts({
        command,
        events,
        projection: {
          runs: runs.map((run) => cancelledRuns.get(run.id) ?? run),
          subagents: archive.subagents,
        },
        now,
      });
    }
    if (command.type === "thread.archive" || command.type === "thread.settle") {
      yield* closePendingLinkRequests({ command, events, threadId: command.threadId, now });
    }

    // Leaving or entering Full access starts or stops repository servers that run a workspace file.
    const runtimeModeChanged =
      command.type === "thread.runtime-mode.set" && command.runtimeMode !== thread.runtimeMode;
    if ((toolOverridesChanged && !skillOverridesChanged) || runtimeModeChanged) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.refresh-mcp-servers`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-session.refresh-mcp-servers" },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }

    if (liveSessions.length > 0) {
      yield* Effect.forEach(
        liveSessions,
        (session) =>
          Effect.gen(function* () {
            // Delegates auto-settle as soon as the parent receives their result. Keep the
            // copy available until idle expiry, just as when releasing the finished task.
            if (
              origin === "auto-settle" &&
              isDelegatedAppThread(thread) &&
              !isProviderNativeSubagentThread(thread) &&
              (yield* backgroundCompactions.forFollowUp(session.id, thread.activeProviderThreadId))
            )
              return;
            yield* emit(
              events,
              command,
            )({
              type: "provider-session.detached",
              threadId: command.threadId,
              driver: session.driver,
              providerInstanceId: session.providerInstanceId,
              occurredAt: now,
              payload: {
                providerSessionId: session.id,
                detachedAt: now,
                reason:
                  command.type === "thread.archive"
                    ? "Thread archived."
                    : command.type === "thread.settle"
                      ? "Thread settled."
                      : workspaceSessionsDetach
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? "Runtime mode changed."
                          : command.type === "thread.tool-overrides.set"
                            ? "Tools changed."
                            : "Provider or model selection changed.",
              },
            });
            const pendingEffect = {
              id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: {
                type: "provider-session.detach",
                providerSessionId: session.id,
                detail:
                  command.type === "thread.archive"
                    ? "Thread archived."
                    : command.type === "thread.settle"
                      ? "Thread settled."
                      : workspaceSessionsDetach
                        ? "Workspace changed."
                        : command.type === "thread.runtime-mode.set"
                          ? "Runtime mode changed."
                          : command.type === "thread.tool-overrides.set"
                            ? "Tools changed."
                            : "Provider or model selection changed.",
                // Terminal detaches revoke MCP credentials; reattachments need other detach reasons to preserve them.
                ...(command.type === "thread.archive" ? { revokeMcpCredential: true } : {}),
              },
            } satisfies PendingOrchestrationEffectV2;
            yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
          }),
        { concurrency: 1, discard: true },
      );
    }

    if (command.type === "thread.archive") {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:terminal.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "terminal.cleanup" },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
    return true;
  });

  const dispatchProviderSessionDetach = Effect.fn("orchestrationV2.dispatch.providerSessionDetach")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "provider-session.detach" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerSessions"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const session = projection.providerSessions.find(
        (candidate) => candidate.id === command.providerSessionId,
      );
      if (session === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${command.providerSessionId} does not belong to thread ${command.threadId}.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          ...(command.reason === undefined ? {} : { reason: command.reason }),
        },
      });
      const pendingEffect = {
        id: `effect:${command.commandId}:provider-session.detach:${command.providerSessionId}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-session.detach",
          providerSessionId: command.providerSessionId,
          ...(command.reason === undefined ? {} : { detail: command.reason }),
        },
      } satisfies PendingOrchestrationEffectV2;
      yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
    },
  );

  const dispatchThreadProjectAdoptFolder = Effect.fn(
    "orchestrationV2.dispatch.threadProjectAdoptFolder",
  )(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "thread.project.adopt-folder" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const reject = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} ${cause}`,
      });
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "runtimeRequests"], { turnItemTypes: [] })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const thread = projection.thread;
    if (thread.deletedAt !== null) return yield* reject("is deleted.");
    if (threadHasUnfinishedWork(projection)) {
      return yield* reject("still has work in progress. Finish or stop it first.");
    }
    const current = yield* projects.get(thread.projectId).pipe(mapDispatchError(command));
    const target = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
    if (Option.isNone(target) || target.value.deletedAt !== null) {
      return yield* reject(`cannot move to missing project ${command.projectId}.`);
    }
    // The thread always lands in the project root, so the move must not change its cwd.
    const cwd = thread.worktreePath ?? Option.getOrUndefined(current)?.workspaceRoot;
    if (cwd !== target.value.workspaceRoot) {
      return yield* reject(`does not work in ${target.value.workspaceRoot}.`);
    }
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: command.threadId,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: { ...thread, projectId: command.projectId, worktreePath: null, updatedAt: now },
    });
  });

  // A turn keeps the modes it started with, so a thread lowered since can hold a broader one.
  // A turn that recorded none is taken as unrestricted.
  const turnStartedModes = (
    attempts: ReadonlyArray<OrchestrationV2RunAttempt>,
    run: OrchestrationV2Run | undefined,
  ) =>
    attempts.find((attempt) => attempt.id === run?.activeAttemptId)?.startedModes ?? {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    };

  // A parked steer is delivered later by the server, without the caller's limit, into a turn
  // whose modes are not recorded yet. Only a caller allowed any turn may park or rewrite one.
  const limitForbidsParkedSteer = Effect.gen(function* () {
    const limit = narrowToCeiling(yield* DispatchModeLimit, runtimeModeCeiling);
    return (
      limit !== undefined &&
      exceededDispatchModeLimit(limit, {
        runtimeMode: "full-access",
        interactionMode: "default",
      }) !== undefined
    );
  });

  const refuseAboveDispatchModeLimit = Effect.fn("orchestrationV2.dispatch.refuseAboveModeLimit")(
    function* (
      command: OrchestrationV2ServerCommand,
      threadId: ThreadId,
      modes: {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      },
    ) {
      const limit = narrowToCeiling(yield* DispatchModeLimit, runtimeModeCeiling);
      const exceeded = limit === undefined ? undefined : exceededDispatchModeLimit(limit, modes);
      if (limit === undefined || exceeded === undefined) return;
      const refusal = {
        threadId,
        mode: exceeded,
        runtimeMode: modes.runtimeMode,
        interactionMode: modes.interactionMode,
      };
      if (limit.refused !== undefined) yield* Ref.set(limit.refused, refusal);
      return yield* new OrchestratorThreadAboveModeLimitError({
        commandId: command.commandId,
        ...refusal,
      });
    },
  );

  const refuseAboveRuntimeModeCeiling = Effect.fn(
    "orchestrationV2.dispatch.refuseAboveRuntimeModeCeiling",
  )(function* (
    command: OrchestrationV2ServerCommand,
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) {
    if (runtimeModeCeiling === undefined) return;
    const runtimeModes = new Map<ThreadId, RuntimeMode>();
    for (const threadId of threadsStartingWork(events)) {
      const thread = yield* findThread(threadId);
      if (thread !== null) runtimeModes.set(threadId, thread.runtimeMode);
    }
    const refusal = runtimeModeCeilingRefusal(
      runtimeModeCeiling.maxRuntimeMode,
      events,
      runtimeModes,
    );
    if (refusal === undefined) return;
    return yield* new OrchestratorRuntimeModeAboveCeilingError({
      commandId: command.commandId,
      ...refusal,
      ...runtimeModeCeiling,
    });
  });

  const dispatchThreadFork = Effect.fn("orchestrationV2.dispatch.threadFork")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.source_thread_id": command.sourceThreadId,
      "orchestration_v2.target_thread_id": command.targetThreadId,
      "orchestration_v2.source_point_type": command.sourcePoint.type,
    });

    const sourceProjection = yield* projectionStore
      .getThreadRecords(command.sourceThreadId, [
        "runs",
        ...(command.sourcePoint.type === "checkpoint" ? (["checkpoints"] as const) : []),
        "providerThreads",
        "providerTurns",
        "attempts",
      ])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.sourceThreadId,
              cause,
            }),
        ),
      );
    // Read under the source's lock; validate the modes copied here, not an earlier read.
    yield* refuseAboveDispatchModeLimit(command, command.sourceThreadId, sourceProjection.thread);
    if (sourceProjection.thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} was deleted.`,
      });
    }
    if (
      command.sideChat === true &&
      (orchestrationV2WorktreePending(
        sourceProjection.thread.worktreePath,
        sourceProjection.runs,
      ) ||
        (yield* worktreeSetupTracker.workspaceIsHeld(command.sourceThreadId)))
    ) {
      const workspaceStatus =
        sourceProjection.thread.worktreePath === null
          ? "has no worktree yet"
          : "is still preparing its worktree";
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.sourceThreadId} ${workspaceStatus}. Start the side chat once its worktree is set up.`,
      });
    }
    if ((yield* findThread(command.targetThreadId)) !== null) {
      return yield* new OrchestratorThreadAlreadyExistsError({
        commandId: command.commandId,
        threadId: command.targetThreadId,
      });
    }

    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);

    // A side chat may open during the parent's first turn; it starts from a digest instead.
    if (
      sourceRun === null &&
      !(command.sideChat === true && command.sourcePoint.type === "latest_stable")
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No stable source run was found for fork source ${command.sourcePoint.type}.`,
      });
    }
    if (sourceRun !== null && !isForkableSourceRunStatus(sourceRun.status)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: forkableSourceRunStatusError(sourceRun),
      });
    }
    const sourceProviderThread =
      sourceRun === null ? undefined : providerThreadForRun(sourceProjection, sourceRun);
    const now = command.createdAt ?? (yield* DateTime.now);
    const emitEvent = emit(events, command);
    const transferId = yield* mapDispatchError(command)(
      idAllocator.allocate.contextTransfer({
        sourceThreadId: sourceProjection.thread.id,
        targetThreadId: command.targetThreadId,
        type: "fork",
      }),
    );
    // A fork the user sees as its own thread stays with its source's group, and an ungrouped
    // source joins a new one with it. A side chat does not, nor does a fork of a thread listed
    // under another, whose group may be stale. The source's lock is held here.
    const groupsFork =
      command.sideChat !== true &&
      canShareGroup(sourceProjection.thread) &&
      (yield* serverSettings.getSettings.pipe(Effect.orDie)).threadGroupsEnabled;
    const sourceGroup = sourceProjection.thread.group ?? undefined;
    const madeGroup =
      groupsFork && sourceGroup === undefined ? newGroupFor(sourceProjection.thread) : undefined;
    const group = groupsFork ? (sourceGroup ?? madeGroup) : undefined;
    const { targetThread, transfer } = yield* threadForkService
      .plan({
        sourceProjection,
        sourceRun,
        sourceProviderThread,
        sourceTokenUsage:
          sourceRun === null
            ? undefined
            : providerTurnForRun(sourceProjection, sourceRun)?.tokenUsage,
        canonicalSourcePoint:
          sourceRun === null
            ? { threadId: sourceProjection.thread.id }
            : contextSourcePointForRun(sourceProjection, sourceRun),
        transferId,
        targetThreadId: command.targetThreadId,
        ...(command.title === undefined ? {} : { title: command.title }),
        ...(command.sideChat ? { sideChat: true } : {}),
        ...(group === undefined ? {} : { group }),
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        createdAt: now,
      })
      .pipe(mapDispatchError(command));

    yield* emitEvent({
      type: "thread.created",
      threadId: command.targetThreadId,
      providerInstanceId: targetThread.providerInstanceId,
      occurredAt: now,
      payload: targetThread,
    });
    if (madeGroup !== undefined) {
      yield* emitEvent({
        type: "thread.tags-updated",
        threadId: sourceProjection.thread.id,
        providerInstanceId: sourceProjection.thread.providerInstanceId,
        occurredAt: now,
        payload: { ...sourceProjection.thread, group: madeGroup },
      });
    }
    yield* emitEvent({
      type: "context-transfer.created",
      threadId: command.targetThreadId,
      providerInstanceId: transfer.sourceProviderInstanceId ?? targetThread.providerInstanceId,
      occurredAt: now,
      payload: transfer,
    });
  });

  const dispatchThreadMergeBack = Effect.fn("orchestrationV2.dispatch.threadMergeBack")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "thread.merge_back" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.source_thread_id": command.sourceThreadId,
      "orchestration_v2.target_thread_id": command.targetThreadId,
      "orchestration_v2.source_point_type": command.sourcePoint.type,
    });

    const sourceProjection = yield* projectionStore
      .getThreadRecords(command.sourceThreadId, [
        "runs",
        "checkpoints",
        "providerThreads",
        "providerTurns",
        "attempts",
        "contextTransfers",
      ])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.sourceThreadId,
              cause,
            }),
        ),
      );
    // The source is unlocked; validate the modes copied here, not an earlier read.
    yield* refuseAboveDispatchModeLimit(command, command.sourceThreadId, sourceProjection.thread);
    const targetProjection = yield* projectionStore
      .getThreadRecords(command.targetThreadId, ["runs", "contextTransfers"])
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.targetThreadId,
              cause,
            }),
        ),
      );

    const sourceTitle = sourceProjection.thread.title;
    const targetTitle = targetProjection.thread.title;
    if (
      sourceProjection.thread.lineage.relationshipToParent !== "fork" ||
      sourceProjection.thread.lineage.parentThreadId !== command.targetThreadId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread "${sourceTitle}" is not a fork of "${targetTitle}".`,
      });
    }
    if (sourceProjection.thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread "${sourceTitle}" was deleted.`,
      });
    }
    if (targetProjection.thread.deletedAt !== null || targetProjection.thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread "${targetTitle}" is archived or deleted.`,
      });
    }
    // Queued runs cannot consume merge-back context. Refuse under the target's
    // command lock before a pending transfer can block its ordinary messages.
    if (targetProjection.runs.some((run) => isActiveRun(run) || run.status === "queued")) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          "Finish or stop the target thread's active work and clear its queue before merging back.",
      });
    }
    const otherPendingMergeBack = targetProjection.contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.status === "pending" &&
        transfer.targetThreadId === command.targetThreadId &&
        transfer.sourceThreadId !== command.sourceThreadId,
    );
    if (otherPendingMergeBack) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread "${targetTitle}" already has pending context from another side chat or fork. Send a message there first.`,
      });
    }

    const sourceRun = runForSourcePoint(sourceProjection, command.sourcePoint);
    if (sourceRun === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No stable source run was found for merge-back source ${command.sourcePoint.type}.`,
      });
    }
    if (sourceRun.status !== "completed" && sourceRun.status !== "waiting") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Merge-back source run ${sourceRun.id} is ${sourceRun.status}; only provider-finished runs are supported.`,
      });
    }

    const forkTransfer = sourceProjection.contextTransfers.findLast(
      (transfer) =>
        transfer.type === "fork" &&
        transfer.sourceThreadId === command.targetThreadId &&
        transfer.targetThreadId === command.sourceThreadId,
    );
    if (forkTransfer === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No fork transfer exists between "${targetTitle}" and "${sourceTitle}".`,
      });
    }

    const sourceProviderThread = providerThreadForRun(sourceProjection, sourceRun);
    const now = command.createdAt ?? (yield* DateTime.now);
    const emitEvent = emit(events, command);
    const transferId = yield* mapDispatchError(command)(
      idAllocator.allocate.contextTransfer({
        sourceThreadId: command.sourceThreadId,
        targetThreadId: command.targetThreadId,
        type: "merge_back",
      }),
    );
    const pendingMergeBackTransfersForPair = targetProjection.contextTransfers.filter(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.status === "pending" &&
        transfer.sourceThreadId === command.sourceThreadId &&
        transfer.targetThreadId === command.targetThreadId,
    );
    const transfer: OrchestrationV2ContextTransfer = {
      id: transferId,
      type: "merge_back",
      sourceThreadId: command.sourceThreadId,
      targetThreadId: command.targetThreadId,
      sourcePoint: contextSourcePointForRun(sourceProjection, sourceRun),
      basePoint: forkTransfer.sourcePoint,
      sourceProviderInstanceId: sourceRun.providerInstanceId,
      targetProviderInstanceId: targetProjection.thread.modelSelection.instanceId,
      targetRunId: null,
      status: "pending",
      resolution: null,
      createdBy: command.createdBy,
      error:
        sourceProviderThread === undefined ? "Source merge-back run has no provider thread." : null,
      createdAt: now,
      updatedAt: now,
      consumedAt: null,
    };

    for (const pendingTransfer of pendingMergeBackTransfersForPair) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.targetThreadId,
        providerInstanceId: sourceRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...pendingTransfer,
          status: "superseded",
          error: `Superseded by merge-back transfer ${transferId}.`,
          updatedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "context-transfer.created",
      threadId: command.targetThreadId,
      providerInstanceId: sourceRun.providerInstanceId,
      occurredAt: now,
      payload: transfer,
    });
  });

  // A message no provider turn can accept is refused before it is stored, so its sender can shorten it.
  const ensureWithinTurnInputLimit = Effect.fn("Orchestrator.ensureWithinTurnInputLimit")(
    function* (
      command: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
      >,
      text: string,
    ) {
      const length = expandAssistantCitationsForProvider(text).length;
      if (length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
        return yield* new OrchestratorCommandRejectedError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes (it has ${length.toLocaleString("en-US")}). Shorten it and try again.`,
        });
      }
    },
  );

  const ensureSteeringMessage = Effect.fn("Orchestrator.ensureSteeringMessage")(function* (
    command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    >,
    message: Pick<OrchestrationV2ConversationMessage, "text" | "attachments" | "context">,
  ) {
    yield* ensureWithinTurnInputLimit(command, message.text);
    if (isNativeMaintenanceCommand(message)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          message.text.trim().toLowerCase() === "/compact"
            ? "Context compaction must run as a separate turn. Queue it or wait for the active turn to finish."
            : "Signing out must run as a separate turn. Queue it or wait for the active turn to finish.",
      });
    }
    if (parseGoalCommand(message) !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          "Goal commands must run as a separate turn. Queue it or wait for the active turn to finish.",
      });
    }
  });

  /**
   * A promoted message's place: the messages queued ahead of it, and the steers already sent into
   * its turn, except those that were queued behind it.
   */
  const promotedSteerAhead = Effect.fn("Orchestrator.promotedSteerAhead")(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "thread">,
    queuedRunId: RunId,
    targetRunId: RunId,
  ) {
    const promoted = projection.runs.find((run) => run.id === queuedRunId);
    const queuedMessageIds = new Set(
      projection.runs.flatMap((run) => (run.status === "queued" ? [run.userMessageId] : [])),
    );
    const sentIntoTurn = [
      ...new Set(
        projection.turnItems.flatMap((item) =>
          item.type === "user_message" &&
          item.runId === targetRunId &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
          item.messageId !== promoted?.userMessageId &&
          !queuedMessageIds.has(item.messageId)
            ? [item.messageId]
            : [],
        ),
      ),
    ];
    const ahead = yield* Effect.forEach(sentIntoTurn, (messageId) =>
      effectOutbox.steers(projection.thread.id, messageId).pipe(
        Effect.map((effects) => {
          const steers = effects.flatMap((effect) =>
            effect.request.type === "provider-turn.steer" ? [effect.request] : [],
          );
          const afterMessageIds = steers.at(-1)?.steerFollowUpAfterMessageIds;
          // Another steer stays behind the runs queued when it was first sent.
          const behind =
            promoted !== undefined &&
            (afterMessageIds === undefined
              ? (steers[0]?.steerFollowUpAfterRunOrdinal ?? -1) >= promoted.ordinal
              : afterMessageIds.includes(promoted.userMessageId));
          return behind ? [] : [messageId];
        }),
      ),
    );
    return [...messagesQueuedAhead(projection, queuedRunId), ...ahead.flat()];
  });

  const dismissPendingSecretRequests = Effect.fn("Orchestrator.dismissPendingSecretRequests")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" | "queued-message.promote-to-steer" | "run.interrupt" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly run: OrchestrationV2Run;
      readonly now: DateTime.Utc;
    }) {
      const pending = yield* projectionStore
        .getThreadRecords(input.command.threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          turnItemRunId: input.run.id,
          turnItemStatuses: ["waiting"],
        })
        .pipe(mapDispatchError(input.command));
      const emitEvent = emit(input.events, input.command);
      for (const item of pending.turnItems) {
        if (
          item.type !== "secret_request" ||
          item.secretStatus !== "pending" ||
          item.deferredUntil !== undefined
        )
          continue;
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: input.command.threadId,
          runId: input.run.id,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.now,
          payload: {
            ...item,
            status: "cancelled",
            secretStatus: "cancelled",
            completedAt: input.now,
            updatedAt: input.now,
          },
        });
      }
    },
  );

  const dispatchSteerIntoRun = Effect.fn("Orchestrator.dispatchSteerIntoRun")(function* (input: {
    readonly command: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      | "runs"
      | "messages"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "subagents"
      | "attempts"
      | "nodes"
      | "thread"
      | "turnItems"
      | "runtimeRequests"
    >;
    readonly modelSelection: ModelSelection;
    readonly targetRunId: OrchestrationV2Run["id"];
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context?: import("@onicode/contracts").OrchestrationMessageContext | undefined;
    readonly createdBy: OrchestrationV2ConversationMessage["createdBy"];
    readonly creationSource: OrchestrationV2ConversationMessage["creationSource"];
    readonly scheduledTaskId?: OrchestrationV2ConversationMessage["scheduledTaskId"];
    readonly senderThreadId?: OrchestrationV2ConversationMessage["senderThreadId"];
    readonly linkedSender?: OrchestrationV2ConversationMessage["linkedSender"];
    readonly idleCompaction?: OrchestrationV2ConversationMessage["idleCompaction"];
    readonly delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"];
    readonly notification?: OrchestrationV2ConversationMessage["notification"];
    readonly followsThreadSelection?: OrchestrationV2ConversationMessage["followsThreadSelection"];
    readonly forceRestart: boolean;
  }) {
    const targetRun = input.projection.runs.find((candidate) => candidate.id === input.targetRunId);
    if (targetRun === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${input.targetRunId} was not found.`,
      });
    }
    yield* ensureSteeringMessage(input.command, input);
    // An explicit restart already gives up the turn, so only steering holds commands back.
    if (!input.forceRestart && isSlashCommand(input)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause:
          "Commands must run as a separate turn. Queue it or wait for the active turn to finish.",
      });
    }
    const targetMessage = input.projection.messages.find(
      (message) => message.id === targetRun.userMessageId,
    );
    if (targetMessage !== undefined && isNativeMaintenanceCommand(targetMessage)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause:
          targetMessage.text.trim().toLowerCase() === "/compact"
            ? "Wait for context compaction to finish before steering the thread."
            : "Wait for sign-out to finish before steering the thread.",
      });
    }
    const rootNodeId = targetRun.rootNodeId;
    if (rootNodeId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${targetRun.id} has no root node.`,
      });
    }
    if (targetRun.status !== "running") {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${targetRun.id} is ${targetRun.status} and cannot be steered.`,
      });
    }
    // The run reads as running until its provider stops, but a steer accepted
    // after Stop never reaches the agent.
    if (yield* stopReachedRun(input.command, input.command.threadId, targetRun.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Target run ${targetRun.id} is stopping and cannot be steered.`,
      });
    }
    const providerThread = input.projection.providerThreads.find(
      (candidate) => candidate.id === targetRun.providerThreadId,
    );
    if (providerThread === undefined || providerThread.providerSessionId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Provider thread ${targetRun.providerThreadId} has no active provider session for steering.`,
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    const providerTurn = input.projection.providerTurns.find(
      (candidate) =>
        candidate.runAttemptId === targetRun.activeAttemptId && candidate.status === "running",
    );
    if (providerTurn === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `No running provider turn found for active run ${targetRun.id}.`,
      });
    }
    const sessionOption = yield* providerSessions.get(providerSessionId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: input.command.commandId,
            commandType: input.command.type,
            cause,
          }),
      ),
    );
    if (Option.isNone(sessionOption)) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Provider session ${providerThread.providerSessionId} is not active.`,
      });
    }

    const session = sessionOption.value;
    const now = yield* DateTime.now;
    const emitEvent = emit(input.events, input.command);
    const selectionChanged = !modelSelectionsEqual(targetRun.modelSelection, input.modelSelection);
    const providerInstanceChanged =
      targetRun.providerInstanceId !== input.modelSelection.instanceId;
    const selectionTransition =
      selectionChanged && !providerInstanceChanged
        ? yield* providerAdapters.get(targetRun.providerInstanceId).pipe(
            Effect.flatMap((adapter) =>
              adapter.planSelectionTransition({
                current: targetRun.modelSelection,
                target: input.modelSelection,
                sessionCapabilities: session.providerSession.capabilities,
              }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestratorProviderAdapterError({
                  commandId: input.command.commandId,
                  providerInstanceId: targetRun.providerInstanceId,
                  cause,
                }),
            ),
          )
        : null;
    if (selectionTransition?.type === "reject") {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: selectionTransition.reason,
      });
    }
    const appendSteeringMessage = Effect.fn("Orchestrator.appendSteeringMessage")(
      function* (messageInput: {
        readonly runId: OrchestrationV2Run["id"];
        readonly nodeId: OrchestrationV2ExecutionNode["id"];
        readonly providerTurnId: typeof providerTurn.id | null;
        readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        readonly providerInstanceId: ProviderInstanceId;
        readonly modelSwitch?: OrchestrationV2ModelSwitch | undefined;
        readonly ordinal?: number;
        readonly awaitsRead?: boolean;
      }) {
        const existingCreatedAt = input.projection.messages.find(
          (candidate) => candidate.id === input.messageId,
        )?.createdAt;
        const message: OrchestrationV2ConversationMessage = {
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          ...(input.delegatedCompletion === undefined
            ? {}
            : { delegatedCompletion: input.delegatedCompletion }),
          ...(input.notification === undefined ? {} : { notification: input.notification }),
          ...(input.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: input.scheduledTaskId }),
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
          ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
          // A steer that leaves the turn is queued again on the thread's pick, not this run's.
          ...(input.followsThreadSelection === true ? { followsThreadSelection: true } : {}),
          id: input.messageId,
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          role: "user",
          text: input.text,
          attachments: input.attachments,
          ...(input.context ? { context: input.context } : {}),
          streaming: false,
          createdAt: existingCreatedAt ?? now,
          updatedAt: now,
        };
        const turnItem: OrchestrationV2TurnItem = {
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          ...(input.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: input.scheduledTaskId }),
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
          ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
          id: idAllocator.derive.userTurnItem({ messageId: input.messageId }),
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerThreadId: messageInput.providerThreadId,
          providerTurnId: messageInput.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: messageInput.ordinal ?? (yield* nextTurnItemOrdinal(input.projection)),
          status: messageInput.awaitsRead === true ? "pending" : "completed",
          title: null,
          startedAt: now,
          completedAt: messageInput.awaitsRead === true ? null : now,
          updatedAt: now,
          type: "user_message",
          messageId: input.messageId,
          inputIntent:
            input.command.type === "queued-message.promote-to-steer"
              ? "promoted_queued_to_steer"
              : "steer",
          text: input.text,
          attachments: input.attachments,
          ...(input.context ? { context: input.context } : {}),
          ...(messageInput.modelSwitch === undefined
            ? {}
            : { modelSwitch: messageInput.modelSwitch }),
        };
        yield* emitEvent({
          type: "message.updated",
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerInstanceId: messageInput.providerInstanceId,
          occurredAt: now,
          payload: message,
        });
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: input.command.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerInstanceId: messageInput.providerInstanceId,
          occurredAt: now,
          payload: notificationTurnItem(
            turnItem,
            message,
            yield* notificationTasks(input.command.threadId, message, input.projection.subagents),
          ),
        });
      },
    );
    // A selection the provider applies on its next turn joins the running
    // turn as a steer and waits for the next turn. Restarting the turn for it
    // would end the turn's native subagents, which a steer must never do.
    const selectionMustApplyNow =
      selectionChanged &&
      (providerInstanceChanged || selectionTransition?.type !== "apply_on_next_turn");
    const attachmentsNeedRestart =
      input.attachments.length > 0 &&
      session.providerSession.capabilities.turns.activeSteeringAcceptsAttachments === false;
    const steeringPolicy = yield* mapDispatchError(input.command)(
      commandPolicy.decideSteeringExecution({
        commandId: input.command.commandId,
        threadId: input.command.threadId,
        providerInstanceId: targetRun.providerInstanceId,
        capabilities: session.providerSession.capabilities,
        forceRestart: input.forceRestart || selectionMustApplyNow || attachmentsNeedRestart,
      }),
    );

    if (steeringPolicy === "active_steering") {
      yield* refuseAboveDispatchModeLimit(
        input.command,
        input.command.threadId,
        turnStartedModes(input.projection.attempts, targetRun),
      );
      // An agent's steer never reaches a live question the turn waits on; queued promotions still steer.
      if (input.command.type === "message.dispatch" && input.creationSource === "mcp") {
        const requestIds = liveQuestionRequestIds({
          runtimeRequests: input.projection.runtimeRequests,
          providerTurns: [providerTurn],
        });
        if (requestIds.length > 0) {
          return yield* new OrchestratorSteerBlockedByQuestionError({
            commandId: input.command.commandId,
            threadId: input.command.threadId,
            requestIds,
          });
        }
      }
      const instanceChanged =
        input.projection.thread.providerInstanceId !== input.modelSelection.instanceId;
      // Only a user's steer carries the picker's selection; the adapter applies it to the live turn.
      const steerCarriesSelection =
        input.delegatedCompletion === undefined && input.notification === undefined;
      if (
        steerCarriesSelection &&
        (instanceChanged ||
          !modelSelectionsEqual(input.projection.thread.modelSelection, input.modelSelection))
      ) {
        yield* emitEvent({
          type: instanceChanged ? "thread.provider-switched" : "thread.model-selection-updated",
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...input.projection.thread,
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            updatedAt: now,
          },
        });
      }
      // User steers unblock a waiting `request_secret` call; background wakes and scheduled runs leave the card open.
      if (
        steerCarriesSelection &&
        input.createdBy === "user" &&
        input.scheduledTaskId === undefined
      ) {
        yield* dismissPendingSecretRequests({
          command: input.command,
          events: input.events,
          run: targetRun,
          now,
        });
      }
      yield* appendSteeringMessage({
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerTurnId: providerTurn.id,
        providerThreadId: providerThread.id,
        providerInstanceId: targetRun.providerInstanceId,
        // A notice whose provider reports reads is pending from this commit, not from the
        // worker's hand-off: a restart in between would leave one nobody read looking read.
        awaitsRead:
          !steerCarriesSelection &&
          session.providerSession.capabilities.turns.activeSteeringConfirmsRead === true,
      });
      const promotedAhead =
        input.command.type === "queued-message.promote-to-steer"
          ? yield* promotedSteerAhead(
              input.projection,
              input.command.queuedRunId,
              targetRun.id,
            ).pipe(mapDispatchError(input.command))
          : undefined;
      yield* Ref.update(input.effects, (existing) => [
        ...existing,
        {
          id: `effect:${input.command.commandId}:provider-turn.steer:${providerTurn.id}`,
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          request: {
            type: "provider-turn.steer",
            providerSessionId,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            messageId: input.messageId,
            ...(steerCarriesSelection ? { modelSelection: input.modelSelection } : {}),
            steerFollowUpAfterRunOrdinal: Math.max(
              0,
              ...input.projection.runs.map((run) => run.ordinal),
            ),
            ...(promotedAhead === undefined ? {} : { steerFollowUpAfterMessageIds: promotedAhead }),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
      return;
    }

    const currentAttempt = input.projection.attempts.find(
      (candidate) => candidate.id === targetRun.activeAttemptId,
    );
    const currentRootNode = input.projection.nodes.find((candidate) => candidate.id === rootNodeId);
    const attemptOrdinal =
      Math.max(
        0,
        ...input.projection.attempts
          .filter((candidate) => candidate.runId === targetRun.id)
          .map((candidate) => candidate.attemptOrdinal),
      ) + 1;
    const nextAttemptId = idAllocator.derive.runAttempt({
      runId: targetRun.id,
      attemptOrdinal,
    });
    const nextRootNodeId = idAllocator.derive.rootNodeAttempt({
      runId: targetRun.id,
      attemptOrdinal,
    });
    let restartProviderThread = providerThread;
    let restartSessionTransition:
      | {
          readonly type: "replace";
          readonly replacementProviderSessionId: ProviderSessionId;
        }
      | { readonly type: "detach" }
      | null = null;
    let restartHandoff: OrchestrationV2ContextHandoff | null = null;
    let restartTransfer: OrchestrationV2ContextTransfer | null = null;
    const restartTargetContinuationKey =
      providerAdapters.getMetadata !== undefined
        ? yield* providerAdapters.getMetadata(input.modelSelection.instanceId).pipe(
            Effect.map((meta) => meta.continuationKey),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    const restartContinuationKeyChanged = !isCompatibleContinuationKey(
      providerThread.continuationKey,
      restartTargetContinuationKey,
    );
    const canResumeAcrossInstances =
      providerInstanceChanged &&
      providerThread.nativeThreadRef !== null &&
      (yield* providerSwitchService
        .plan({
          projection: {
            ...input.projection,
            thread: { ...input.projection.thread, modelSelection: targetRun.modelSelection },
          },
          targetModelSelection: input.modelSelection,
        })
        .pipe(mapDispatchError(input.command))).transition.type === "restart_and_resume";
    const requiresProviderThreadHandoff =
      (providerInstanceChanged && !canResumeAcrossInstances) ||
      restartContinuationKeyChanged ||
      selectionTransition?.type === "create_with_handoff";
    const requiresProviderSessionRestart =
      canResumeAcrossInstances || selectionTransition?.type === "restart_session";
    if (requiresProviderThreadHandoff) {
      const targetAdapter = yield* providerAdapters.get(input.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: input.command.commandId,
              providerInstanceId: input.modelSelection.instanceId,
              cause,
            }),
        ),
      );
      const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: input.command.commandId,
              providerInstanceId: input.modelSelection.instanceId,
              cause,
            }),
        ),
      );
      yield* mapDispatchError(input.command)(
        commandPolicy.ensureContextHandoff({
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          capabilities: targetCapabilities,
          strategy: "full_thread_summary",
        }),
      );
      // A scheduled fresh session's run moves to a provider thread of its own, which records the
      // session's first run like the thread the session started on. Reuse an existing thread for
      // this provider inside the same scheduled session when switching back and forth.
      const scheduledSessionStart = scheduledConversationStart(input.projection, targetRun);
      const existingTargetProviderThread = (() => {
        const match = sessionProviderThreadForProvider(
          input.projection,
          input.modelSelection.instanceId,
          scheduledSessionStart,
          undefined,
          restartTargetContinuationKey,
        );
        if (match !== undefined && match.id !== providerThread.id) return match;
        return scheduledSessionStart !== undefined
          ? undefined
          : rootProviderThreadsForProvider(
              input.projection,
              input.modelSelection.instanceId,
              undefined,
              restartTargetContinuationKey,
            ).find((candidate) => candidate.id !== providerThread.id);
      })();
      const targetProviderSessionId =
        existingTargetProviderThread?.providerSessionId ??
        (yield* mapDispatchError(input.command)(
          providerSessionIdFor({
            adapter: targetAdapter,
            providerInstanceId: input.modelSelection.instanceId,
            threadId: input.command.threadId,
          }),
        ));
      const targetProviderThreadBase: OrchestrationV2ProviderThread =
        existingTargetProviderThread === undefined
          ? {
              id: idAllocator.derive.pendingProviderThread({
                driver: targetAdapter.driver,
                attemptId: nextAttemptId,
              }),
              driver: targetAdapter.driver,
              providerInstanceId: input.modelSelection.instanceId,
              providerSessionId: targetProviderSessionId,
              appThreadId: input.command.threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "not_loaded",
              firstRunOrdinal: scheduledSessionStart ?? targetRun.ordinal,
              lastRunOrdinal: targetRun.ordinal,
              handoffIds: [],
              forkedFrom: null,
              ...(restartTargetContinuationKey === undefined
                ? {}
                : { continuationKey: restartTargetContinuationKey }),
              createdAt: now,
              updatedAt: now,
            }
          : {
              ...existingTargetProviderThread,
              providerSessionId: targetProviderSessionId,
              lastRunOrdinal: targetRun.ordinal,
              ...(existingTargetProviderThread.continuationKey === undefined &&
              restartTargetContinuationKey !== undefined
                ? { continuationKey: restartTargetContinuationKey }
                : {}),
              updatedAt: now,
            };
      const transferId = yield* mapDispatchError(input.command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: input.command.threadId,
          targetThreadId: input.command.threadId,
          type: "provider_handoff",
        }),
      );
      const conversation = conversationRuns(input.projection, targetRun);
      const contextBoundary = conversation.boundary;
      // U0 (fixes D18): When switching back to a provider instance that ALREADY holds a native
      // provider thread for this conversation (e.g. A -> B -> A snap-back/failover), replay ONLY
      // the delta runs since that provider thread last saw the conversation.
      const targetLastCompletedRun =
        existingTargetProviderThread !== undefined &&
        existingTargetProviderThread.nativeThreadRef !== null
          ? lastDeliveredRunForProviderThread(input.projection, existingTargetProviderThread.id)
          : undefined;
      const useDeltaHandoff = targetLastCompletedRun !== undefined;
      const deltaRunIds = useDeltaHandoff
        ? new Set(
            input.projection.runs
              .filter(
                (run) =>
                  conversation.runIds.has(run.id) &&
                  run.ordinal > targetLastCompletedRun.ordinal &&
                  run.ordinal <= targetRun.ordinal,
              )
              .map((run) => run.id),
          )
        : conversation.runIds;
      const handoffCoveredFrom = useDeltaHandoff
        ? Math.min(targetRun.ordinal, targetLastCompletedRun.ordinal + 1)
        : Math.max(1, contextBoundary);
      restartHandoff = yield* contextHandoffService
        .prepareProviderHandoff({
          threadId: input.command.threadId,
          targetRunId: targetRun.id,
          transferId,
          fromProviderThreadIds: [providerThread.id],
          toProviderThreadId: targetProviderThreadBase.id,
          fromProviderInstanceId: targetRun.providerInstanceId,
          toProviderInstanceId: input.modelSelection.instanceId,
          coveredRunOrdinals: { from: handoffCoveredFrom, to: targetRun.ordinal },
          strategy: useDeltaHandoff ? "delta_since_target_last_seen" : "full_thread_summary",
          items: (yield* readHandoffItems(
            input.command.threadId,
            useDeltaHandoff
              ? [...deltaRunIds]
              : contextBoundary === 0
                ? undefined
                : [...conversation.runIds],
          )).filter((item) =>
            useDeltaHandoff
              ? item.runId !== null && deltaRunIds.has(item.runId)
              : item.runId === null || conversation.runIds.has(item.runId),
          ),
          runs: input.projection.runs,
          createdAt: now,
        })
        .pipe(mapDispatchError(input.command));
      restartProviderThread = {
        ...targetProviderThreadBase,
        handoffIds: Array.from(
          new Set([...targetProviderThreadBase.handoffIds, restartHandoff.id]),
        ),
      };
      restartTransfer = {
        id: transferId,
        type: "provider_handoff",
        sourceThreadId: input.command.threadId,
        targetThreadId: input.command.threadId,
        sourcePoint: contextSourcePointForRun(input.projection, targetRun),
        basePoint: null,
        sourceProviderInstanceId: targetRun.providerInstanceId,
        targetProviderInstanceId: input.modelSelection.instanceId,
        targetRunId: targetRun.id,
        status: "consumed",
        resolution: {
          strategy: "portable_context",
          contextHandoffId: restartHandoff.id,
        },
        createdBy: input.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      restartSessionTransition = { type: "detach" };
    } else if (requiresProviderSessionRestart) {
      const nextProviderSessionId = yield* mapDispatchError(input.command)(
        idAllocator.allocate.providerSession({
          providerInstanceId: input.modelSelection.instanceId,
          threadId: input.command.threadId,
        }),
      );
      restartProviderThread = {
        ...providerThread,
        providerInstanceId: input.modelSelection.instanceId,
        providerSessionId: nextProviderSessionId,
        status: "not_loaded",
        updatedAt: now,
      };
      restartSessionTransition = {
        type: "replace",
        replacementProviderSessionId: nextProviderSessionId,
      };
    }
    const checkpointCwd = yield* resolveCheckpointCwd(
      input.projection.thread,
      input.modelSelection,
    ).pipe(mapDispatchError(input.command));
    const checkpointScope = yield* checkpointService
      .prepareRootRunScope({
        threadId: input.command.threadId,
        runId: targetRun.id,
        rootNodeId: nextRootNodeId,
        providerThreadId: restartProviderThread.id,
        cwd: checkpointCwd ?? input.projection.thread.worktreePath ?? session.providerSession.cwd,
        createdAt: now,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: input.command.commandId,
              commandType: input.command.type,
              cause,
            }),
        ),
      );
    const restartedRun: OrchestrationV2Run = {
      ...targetRun,
      providerInstanceId: input.modelSelection.instanceId,
      modelSelection: input.modelSelection,
      providerThreadId: restartProviderThread.id,
      rootNodeId: nextRootNodeId,
      activeAttemptId: nextAttemptId,
      userMessageId: input.messageId,
      status: "starting",
      contextHandoffId: restartHandoff?.id ?? targetRun.contextHandoffId,
    };
    const nextAttempt: OrchestrationV2RunAttempt = {
      id: nextAttemptId,
      runId: targetRun.id,
      attemptOrdinal,
      rootNodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      providerThreadId: restartProviderThread.id,
      providerTurnId: null,
      reason: "steering_restart",
      status: "pending",
      startedAt: null,
      completedAt: null,
    };
    const nextRootNode: OrchestrationV2ExecutionNode = {
      id: nextRootNodeId,
      threadId: input.command.threadId,
      runId: targetRun.id,
      parentNodeId: null,
      rootNodeId: nextRootNodeId,
      kind: "root_turn",
      status: "pending",
      countsForRun: true,
      providerThreadId: restartProviderThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: checkpointScope.id,
      startedAt: null,
      completedAt: null,
    };
    if (currentAttempt !== undefined) {
      yield* emitEvent({
        type: "run-attempt.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerInstanceId: targetRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...currentAttempt,
          status: "superseded",
          completedAt: now,
          userMessageId: targetRun.userMessageId,
        },
      });
    }
    if (currentRootNode !== undefined) {
      yield* emitEvent({
        type: "node.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerInstanceId: targetRun.providerInstanceId,
        occurredAt: now,
        payload: { ...currentRootNode, status: "interrupted", completedAt: now },
      });
    }
    if (selectionChanged) {
      yield* emitEvent({
        type: providerInstanceChanged
          ? "thread.provider-switched"
          : "thread.model-selection-updated",
        threadId: input.command.threadId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...input.projection.thread,
          providerInstanceId: input.modelSelection.instanceId,
          modelSelection: input.modelSelection,
          updatedAt: now,
        },
      });
    }
    if (requiresProviderThreadHandoff || requiresProviderSessionRestart) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: input.command.threadId,
        driver: restartProviderThread.driver,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartProviderThread,
      });
    }
    if (restartHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartHandoff,
      });
    }
    if (restartTransfer !== null) {
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: input.command.threadId,
        runId: targetRun.id,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartTransfer,
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: restartedRun,
    });
    yield* emitEvent({
      type: "run-attempt.created",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: nextAttempt,
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: nextRootNode,
    });
    yield* emitEvent({
      type: "checkpoint-scope.created",
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerInstanceId: input.modelSelection.instanceId,
      occurredAt: now,
      payload: checkpointScope,
    });
    // The restart replaces the run's input, so the wake it was running can no longer be
    // settled at its terminal. Its provider turn was running, so the wake already landed.
    yield* acceptDelegatedCompletionDelivery({
      command: input.command,
      events: input.events,
      projection: input.projection,
      messageId: targetRun.userMessageId,
      now,
    });
    const steeringOrdinal = yield* nextTurnItemOrdinal(input.projection);
    if (restartHandoff !== null) {
      const covered = restartHandoff.coveredRunOrdinals;
      const conversation = conversationRuns(input.projection, targetRun);
      const coveredRuns = input.projection.runs.filter(
        (run) =>
          conversation.runIds.has(run.id) &&
          isHandoffSourceRun(run) &&
          run.ordinal >= covered.from &&
          run.ordinal <= covered.to,
      );
      const endpoints = handoffSourceEndpoints(
        coveredRuns.length > 0 ? coveredRuns : [targetRun],
        input.modelSelection.instanceId,
      );
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: nextRootNodeId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: buildHandoffTurnItem({
          id: idAllocator.derive.runSignalTurnItem({
            runId: targetRun.id,
            signal: `context-handoff:${restartHandoff.id}`,
          }),
          threadId: input.command.threadId,
          runId: targetRun.id,
          nodeId: nextRootNodeId,
          providerThreadId: restartProviderThread.id,
          ordinal: steeringOrdinal,
          title: "Provider handoff",
          now,
          handoff: restartHandoff,
          fromProviderInstanceIds: endpoints.fromProviderInstanceIds,
          toProviderInstanceId: input.modelSelection.instanceId,
          fromModelSelections: endpoints.fromModelSelections,
          toModel: input.modelSelection.model,
        }),
      });
    }
    yield* dismissPendingSecretRequests({
      command: input.command,
      events: input.events,
      run: targetRun,
      now,
    });
    yield* appendSteeringMessage({
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerTurnId: null,
      providerThreadId: restartProviderThread.id,
      providerInstanceId: input.modelSelection.instanceId,
      // Measured on the pre-restart projection, so the rewritten run is not its own baseline.
      ...(restartHandoff === null ? modelSwitchSince(input.projection, input.modelSelection) : {}),
      ordinal: restartHandoff === null ? steeringOrdinal : steeringOrdinal + 1,
    });
    const interruptedAttemptId = targetRun.activeAttemptId;
    if (interruptedAttemptId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Active run ${targetRun.id} has no attempt to interrupt.`,
      });
    }
    yield* Ref.update(input.effects, (existing) => [
      ...existing,
      {
        id: `effect:${input.command.commandId}:provider-turn.restart:${providerTurn.id}`,
        commandId: input.command.commandId,
        threadId: input.command.threadId,
        request: {
          type: "provider-turn.restart",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
          interruptedAttemptId,
          runId: targetRun.id,
          ...(restartSessionTransition === null
            ? {}
            : { sessionTransition: restartSessionTransition }),
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
  });

  // Providers own native subagent conversations; messages cannot target them, and adapters ask questions on the parent.
  const refuseNativeSubagentMessage = Effect.fnUntraced(function* (
    command: Pick<OrchestrationV2Command, "commandId"> & { readonly threadId: ThreadId },
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (isProviderNativeSubagentThread(thread)) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    return thread;
  });

  const refuseMovedThread = Effect.fnUntraced(function* (
    command: { readonly commandId: CommandId; readonly threadId: ThreadId },
    handoff: OrchestrationV2ThreadProjection["thread"]["handoff"],
  ) {
    if (handoff?.state === "departing" || handoff?.state === "departed") {
      return yield* new OrchestratorThreadMovedError({
        commandId: command.commandId,
        threadId: command.threadId,
        label: handoff.label,
        state: handoff.state,
      });
    }
  });

  const dispatchMessage = Effect.fn("Orchestrator.dispatchMessage")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const preflightReservation: { id?: string | undefined; bound: boolean } = { bound: false };
    return yield* dispatchMessageBody(command, events, effects, preflightReservation).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          !preflightReservation.bound &&
          preflightReservation.id !== undefined &&
          Option.isSome(poolRouterOption)
            ? poolRouterOption.value.releaseReservation(preflightReservation.id).pipe(Effect.ignore)
            : Effect.void,
        ),
      ),
    );
  });

  const dispatchMessageBody = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    preflightReservation: { id?: string | undefined; bound: boolean },
  ) {
    yield* ensureWithinTurnInputLimit(command, command.text);
    const keepRunIds = [
      command.manualContinuationOfRunId,
      command.restartContinuationOfRunId,
      command.usageLimitContinuationOfRunId,
      command.failoverContinuationOfRunId,
      command.steerFollowUpOfRunId,
      command.steerMissedRunId,
      command.delegatedCompletion?.parentRunId,
      ...(command.dispatchMode.type === "steer_active" ||
      command.dispatchMode.type === "restart_active"
        ? [command.dispatchMode.targetRunId]
        : []),
    ].flatMap((runId) => (runId === undefined ? [] : [runId]));
    // Idle compaction's busy check looks for a delegated result's message under any old run.
    let projection = yield* getProjectionWithPendingEvents(
      command.threadId,
      events,
      command.idleCompaction === undefined
        ? {
            keepRunIds,
            keepMessageId: command.messageId,
            ...(command.createdBy === "user" &&
            command.dispatchMode.type === "start_immediately" &&
            (command.deliveryIntent === undefined || command.deliveryIntent === "auto") &&
            command.notification === undefined &&
            keepRunIds.length === 0
              ? {
                  omitOlderCompletedRuns: true as const,
                  ...(command.modelSelection === undefined
                    ? {}
                    : {
                        omitOlderCompletedRunsForProviderInstanceId:
                          command.modelSelection.instanceId,
                      }),
                }
              : {}),
          }
        : undefined,
    );
    const steerSourceRunId = command.steerFollowUpOfRunId ?? command.steerMissedRunId;
    // The command projection holds no notifications. These are the source run's unread ones
    // and those already queued again, which the requeue closed as cancelled.
    const sourceNotices =
      steerSourceRunId === undefined
        ? []
        : (yield* projectionStore
            .getThreadRecords(command.threadId, ["turnItems"], {
              turnItemTypes: ["notification"],
              turnItemStatuses: ["pending", "cancelled"],
              turnItemRunIds: [steerSourceRunId],
            })
            .pipe(mapDispatchError(command))).turnItems;
    // A notice its provider never read stays pending in the run it was steered into. The commit
    // that queues it again, or finds nothing left to deliver, closes that item with it, so no
    // crash between the two can lose the notice.
    const noticeItemId = idAllocator.derive.userTurnItem({ messageId: command.messageId });
    const unreadNotice = sourceNotices.find(
      (item) => item.id === noticeItemId && item.status === "pending",
    );
    const retireUnreadNotice = Effect.gen(function* () {
      if (unreadNotice === undefined || unreadNotice.runId === null) return;
      const now = yield* DateTime.now;
      const providerInstanceId = projection.runs.find(
        (run) => run.id === unreadNotice.runId,
      )?.providerInstanceId;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: unreadNotice.runId,
        ...(unreadNotice.nodeId === null ? {} : { nodeId: unreadNotice.nodeId }),
        ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
        occurredAt: now,
        payload: {
          ...unreadNotice,
          status: "cancelled" as const,
          completedAt: now,
          updatedAt: now,
        },
      });
    });
    if (steerSourceRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === steerSourceRunId);
      if (
        source === undefined ||
        (command.dispatchMode.type !== "queue_after_active" &&
          (command.steerMissedRunId === undefined ||
            command.dispatchMode.type !== "start_immediately")) ||
        !projection.messages.some(
          (message) => message.id === command.messageId && message.runId === source.id,
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: projection.thread,
        });
        yield* retireUnreadNotice;
        return;
      }
    }
    if (yield* isStaleQuestionWake(projection, command.messageId, command.notification)) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: yield* DateTime.now,
        payload: projection.thread,
      });
      yield* retireUnreadNotice;
      return;
    }
    const targetInstanceId = (command.modelSelection ?? projection.thread.modelSelection)
      .instanceId;
    const activeProviderThreadAtDispatch = projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    );
    const activeProviderInstanceId = activeProviderThreadAtDispatch?.providerInstanceId;
    const routedProviderThreadAtDispatch =
      command.freshContext === true
        ? activeProviderThreadAtDispatch
        : (conversationProviderThread(projection, contextBoundaryOrdinal(projection)) ??
          activeProviderThreadAtDispatch);
    const routedProviderInstanceId = routedProviderThreadAtDispatch?.providerInstanceId;
    const targetContinuationKeyAtDispatch =
      providerAdapters.getMetadata !== undefined &&
      (activeProviderThreadAtDispatch?.continuationKey !== undefined ||
        routedProviderThreadAtDispatch?.continuationKey !== undefined)
        ? yield* providerAdapters.getMetadata(targetInstanceId).pipe(
            Effect.map((meta) => meta.continuationKey),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    const continuationKeyChangedAtDispatch =
      !isCompatibleContinuationKey(
        activeProviderThreadAtDispatch?.continuationKey,
        targetContinuationKeyAtDispatch,
      ) ||
      !isCompatibleContinuationKey(
        routedProviderThreadAtDispatch?.continuationKey,
        targetContinuationKeyAtDispatch,
      );
    // Another provider (or same instance after a continuation-key change) is handed what ran
    // since it last saw the thread, which can be older than the recent runs, so read full history.
    if (
      (activeProviderInstanceId !== undefined && activeProviderInstanceId !== targetInstanceId) ||
      (routedProviderInstanceId !== undefined && routedProviderInstanceId !== targetInstanceId) ||
      continuationKeyChangedAtDispatch
    ) {
      projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    }
    if (command.manualContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.manualContinuationOfRunId);
      const limited = latestRootProviderFailure(source ?? null, projection.turnItems);
      if (
        command.dispatchMode.type !== "start_immediately" ||
        source === undefined ||
        (source.status !== "interrupted" &&
          !(source.status === "failed" && limited?.class === "usage_limit")) ||
        latestExecutedRun(projection.runs)?.id !== source.id ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This thread can no longer be resumed from that run.",
        });
      }
    }
    if (command.usageLimitContinuationOfRunId !== undefined) {
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const failure = latestRootProviderFailure(run, projection.turnItems);
      const recovery = projection.thread.limitRecovery;
      const now = yield* DateTime.now;
      const normalizedFailureReset = normalizeLimitRecoveryReset(
        failure?.resetAt,
        run
          ? DateTime.toEpochMillis(run.completedAt ?? projection.thread.updatedAt)
          : DateTime.toEpochMillis(now),
      );
      if (
        run?.id !== command.usageLimitContinuationOfRunId ||
        failure?.class !== "usage_limit" ||
        threadShellFromProjection(projection).lastErrorClass !== "usage_limit" ||
        !recovery?.autoResume ||
        recovery.requestId !== command.usageLimitRecoveryRequestId ||
        recovery.runId !== run.id ||
        recovery.resetAt !== normalizedFailureReset?.resetIso ||
        Date.parse(recovery.resetAt) > DateTime.toEpochMillis(now) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.settledOverride === "settled" ||
        projection.thread.providerInstanceId !== run.providerInstanceId ||
        // The continuation resumes the conversation's session, not a scheduled fresh one.
        run.providerThreadId !==
          (conversationProviderThread(projection, contextBoundaryOrdinal(projection))?.id ??
            null) ||
        projection.runtimeRequests.some((request) => request.status === "pending") ||
        (projection.thread.snoozedUntil != null &&
          DateTime.toEpochMillis(projection.thread.snoozedUntil) > DateTime.toEpochMillis(now))
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: {
            ...projection.thread,
            ...(recovery?.autoResume &&
            recovery.requestId === command.usageLimitRecoveryRequestId &&
            recovery.runId === command.usageLimitContinuationOfRunId &&
            (projection.thread.providerInstanceId !== run?.providerInstanceId ||
              projection.runtimeRequests.some((request) => request.status === "pending") ||
              (projection.thread.snoozedUntil != null &&
                DateTime.toEpochMillis(projection.thread.snoozedUntil) >
                  DateTime.toEpochMillis(now)))
              ? { limitRecovery: { ...recovery, requestId: command.commandId } }
              : {}),
          },
        });
        return;
      }
    }

    if (command.failoverContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.failoverContinuationOfRunId);
      const failure = latestRootProviderFailure(source ?? null, projection.turnItems);
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const hasActiveBackgroundWork = projection.providerThreads.some((providerThread) =>
        backgroundWorkHoldsCompletion(providerThread.pendingBackgroundTasks ?? []),
      );
      const recovery = projection.thread.limitRecovery;
      const isAutoLimitSnooze =
        recovery != null &&
        source !== undefined &&
        recovery.runId === source.id &&
        projection.thread.snoozedUntil != null &&
        DateTime.formatIso(projection.thread.snoozedUntil) === recovery.resetAt;
      const manuallySnoozed =
        projection.thread.snoozedUntil != null &&
        DateTime.toEpochMillis(projection.thread.snoozedUntil) > nowMs &&
        !isAutoLimitSnooze;
      const failoverChain = source === undefined ? [] : walkFailoverChain(source, projection.runs);
      let crossAccountHops = 0;
      for (let i = 1; i < failoverChain.length; i += 1) {
        if (failoverChain[i]!.providerInstanceId !== failoverChain[i - 1]!.providerInstanceId) {
          crossAccountHops += 1;
        }
      }
      const failureSignal = classifyPoolFailureSignal(failure);
      const isSameInstanceResume =
        source !== undefined &&
        command.modelSelection !== undefined &&
        command.modelSelection.instanceId === source.providerInstanceId;
      const sameInstanceAllowed =
        !isSameInstanceResume ||
        (yield* serverSettings.getSettings.pipe(Effect.orDie)).autoResumeLimitedThreads;
      if (
        command.dispatchMode.type !== "start_immediately" ||
        command.modelSelection === undefined ||
        source === undefined ||
        !sameInstanceAllowed ||
        latestExecutedRun(projection.runs)?.id !== source.id ||
        source.status !== "failed" ||
        // Bound cross-account hops to 4 (matching ProviderPoolRouter) while permitting
        // same-account recovery after hops are spent, with a 12-run overall chain ceiling.
        (!isSameInstanceResume && crossAccountHops >= 4) ||
        failoverChain.length >= 12 ||
        projection.thread.providerInstanceId !== source.providerInstanceId ||
        failureSignal === null ||
        projection.thread.accountRouting?.mode !== "auto" ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.settledOverride === "settled" ||
        manuallySnoozed ||
        hasActiveBackgroundWork ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: { ...projection.thread },
        });
        return;
      }
    }

    if (command.restartContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.restartContinuationOfRunId);
      const sourceFailure =
        source === undefined ? null : latestRootProviderFailure(source, projection.turnItems);
      if (
        !source ||
        !(
          isRestartContinuationSource(source, projection.providerTurns) ||
          isProviderExitContinuationSource(source, projection.providerTurns, sourceFailure) ||
          continuationFailedBeforePrompt(source, projection.providerTurns)
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.providerInstanceId !== source.providerInstanceId ||
        projection.runs.some(
          (run) =>
            run.id !== source.id &&
            run.status !== "queued" &&
            !cancelledBeforeStart(run) &&
            runRanAfter(run, source),
        ) ||
        (yield* stopReachedRun(command, command.threadId, source.id))
      ) {
        // Preserve the current row so stale automatic deliveries receive an
        // accepted receipt without changing work or repeatedly retrying.
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: projection.thread,
        });
        return;
      }
    }

    // The service checked idleness before this command; a run or a delegated result that landed
    // since makes the thread busy, and that turn refreshes the cache anyway. It measured the active
    // session, so skip when the next message resumes another one (after a scheduled fresh run), a
    // later run replaced it, or the selection moved to another instance.
    if (
      (command.idleCompaction === "beforeCacheExpires" &&
        (projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null ||
          (command.idleCompactionProviderThreadId !== undefined &&
            command.idleCompactionProviderThreadId !== projection.thread.activeProviderThreadId) ||
          activeProviderInstanceId !==
            (command.modelSelection ?? projection.thread.modelSelection).instanceId ||
          conversationProviderThread(projection, contextBoundaryOrdinal(projection))?.id !==
            projection.thread.activeProviderThreadId ||
          projection.runs.some(
            (run) =>
              run.status === "queued" ||
              isActiveRun(run) ||
              (run.delegatedCompletion?.disposition === "open" &&
                run.delegatedCompletion.delivery !== null &&
                !projection.messages.some(
                  (message) => message.id === run.delegatedCompletion?.delivery?.messageId,
                )),
          ))) ||
      // A client offers compaction on return by the active session's usage; after a scheduled
      // fresh run that is the schedule's, while the message resumes the main conversation.
      (command.idleCompaction === "onReturn" &&
        conversationProviderThread(projection, contextBoundaryOrdinal(projection))?.id !==
          projection.thread.activeProviderThreadId)
    ) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: yield* DateTime.now,
        payload: projection.thread,
      });
      return;
    }

    // Only the session a wake came from can drain it; after a handoff it would prompt the new
    // provider. The old session closes through its idle release once its wake is retired.
    if (
      isHandedOffWakeSource(projection, command.continuationProviderThreadId) ||
      queuesBehindHandOff(projection, command.continuationProviderThreadId)
    ) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: yield* DateTime.now,
        payload: projection.thread,
      });
      return;
    }

    if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          projection.thread.deletedAt !== null
            ? `Thread ${command.threadId} is deleted.`
            : `Thread ${command.threadId} is archived.`,
      });
    }

    if (projection.thread.lastVisitedAt === null && !isNativeMaintenanceCommand(command)) {
      const now = yield* DateTime.now;
      // Null keeps imported history read. The first fresh dispatch establishes
      // a read watermark so its completion can be unread on every client.
      // Offset it so a completion in the same millisecond is still unread.
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          lastVisitedAt: DateTime.subtract(now, { milliseconds: 1 }),
        },
      });
      projection = applyToProjection(projection, event);
    }

    // Ordinary steers follow their target. A delegated wake belongs to the task that
    // spawned the work, which delegatedTaskRuns traces through its delivery message.
    const taskSourceRunId =
      command.restartContinuationOfRunId ??
      command.failoverContinuationOfRunId ??
      (command.delegatedCompletion === undefined ? command.steerFollowUpOfRunId : undefined);
    const continuedTaskId = projection.runs.find((run) =>
      taskSourceRunId === undefined
        ? command.senderThreadId === command.threadId && isActiveRun(run)
        : run.id === taskSourceRunId,
    )?.delegatedTaskId;

    if (projection.thread.settledOverride !== null) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        settledOverride: null,
        settledAt: null,
        unsettledAt:
          projection.thread.settledOverride === "active"
            ? (projection.thread.unsettledAt ?? null)
            : now,
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.unsettled",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      projection = applyToProjection(projection, event);
    }
    // Background wakes, delegated completions and scheduled-task runs continue work the user
    // already snoozed, so only a message someone actually sent ends the snooze.
    const automaticWake =
      command.notification !== undefined ||
      command.delegatedCompletion !== undefined ||
      command.scheduledTaskId !== undefined;
    if (projection.thread.snoozedUntil != null && !automaticWake) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        snoozedUntil: null,
        snoozedAt: null,
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.unsnoozed",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      projection = applyToProjection(projection, event);
    }
    const userMessages = projection.messages.filter((message) => message.role === "user");
    // The recent runs can hold only a `/compact` while an older prompt
    // exists, so when every loaded prompt is one, every user message is checked.
    const onlyMaintenanceHistory = [
      ...userMessages,
      ...projection.turnItems.flatMap((item) => (item.type === "user_message" ? [item] : [])),
    ].every(isNativeMaintenanceCommand)
      ? projectionStore
          .getThreadRecords(command.threadId, ["messages"], { messageRoles: ["user"] })
          .pipe(
            // A thread this command creates has no stored messages yet.
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () => Effect.succeed({ messages: [] }),
            }),
            Effect.map(({ messages }) => [...messages, ...userMessages]),
            Effect.map((all) => all.length > 0 && all.every(isNativeMaintenanceCommand)),
            mapDispatchError(command),
          )
      : Effect.succeed(false);
    // A thread named before its first message (for example by an MCP launch that tracks an issue)
    // keeps that name instead of a title generated from a terse prompt such as "work on this".
    // A `/compact` or `/logout` is not that first message.
    if (
      !isNativeMaintenanceCommand(command) &&
      !hasTitleSetBeforeFirstMessage(projection.thread, command.titleSeed) &&
      ((command.titleSeed !== undefined &&
        (yield* projectionStore
          .getMessageCount(command.threadId)
          .pipe(mapDispatchError(command))) === 0) ||
        (command.createdBy === "user" && (yield* onlyMaintenanceHistory)))
    ) {
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        ...projection.thread,
        title: command.titleSeed ?? projection.thread.title,
        titleRegeneration: { requestId: command.commandId, startedAt: now },
        // Unknown until the generator answers, so a generation that fails is tried again.
        generatedTitle: { needsRefinement: true, refinements: 0, coveredAt: null },
        updatedAt: now,
      };
      const event = yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: thread,
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "initial",
          messageId: command.messageId,
        }),
      ]);
      projection = applyToProjection(projection, event);
    }
    let modelSelection = command.modelSelection ?? projection.thread.modelSelection;
    // Native goal commands must not steer an existing turn.
    const parsedGoalCommand = parseGoalCommand(command);
    const goalCommand =
      parsedGoalCommand === null ||
      (yield* goalDriverFor(command, modelSelection.instanceId)) === undefined
        ? null
        : parsedGoalCommand;
    // A goal command keeps the run it was sent at; the goal handling below queues it.
    let dispatchMode =
      goalCommand === null
        ? resolveMessageDispatch(projection, command)
        : resolveMessageDispatchIntent(projection, command.dispatchMode, command.deliveryIntent);
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      const turn = latestProviderTurnForAttempt(
        projection.providerTurns.filter((candidate) => candidate.nodeId === target?.rootNodeId),
        target?.activeAttemptId,
      );
      // The client may still show a running turn while its completion is being
      // projected. Preserve the submission as a new turn when steering is too late.
      if (
        target !== undefined &&
        (target.status === "completed" ||
          (dispatchMode.type === "restart_active" && !isActiveRun(target)) ||
          ((target.status === "running" || target.status === "waiting") &&
            turn !== undefined &&
            (turn.status === "completed" ||
              (dispatchMode.type === "restart_active" &&
                turn.status !== "pending" &&
                turn.status !== "running"))))
      ) {
        dispatchMode = { type: "start_immediately" };
      }
    }
    // Stop leaves the run reading as running until its provider stops. A plain
    // send in that window queues behind the stopped queue instead of steering
    // text the agent never receives, and like any user send it releases the
    // hold; an explicit steer still fails below.
    if (
      command.deliveryIntent === "auto" &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") &&
      (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId))
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    // An agent's automatic send must not overtake its own earlier message still queued
    // (e.g. behind /compact), or the agent receives them out of send order. A message it
    // explicitly queued as a later turn is no such barrier.
    const senderKey = agentSenderKey(command);
    if (
      command.deliveryIntent === "auto" &&
      senderKey !== undefined &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      const missing = new Set(
        projection.runs
          .filter(
            (run) =>
              run.status === "queued" && run.queueHeld !== true && run.explicitQueue !== true,
          )
          .map((run) => run.userMessageId),
      );
      // The command projection already holds queued messages; read only any it lacks.
      let agentQueued = false;
      if (missing.size > 0) {
        for (const message of projection.messages) {
          if (!missing.delete(message.id)) continue;
          if (agentSenderKey(message) === senderKey) {
            agentQueued = true;
            break;
          }
        }
      }
      if (!agentQueued && missing.size > 0) {
        const read = yield* projectionStore
          .getMessagesById(command.threadId, [...missing])
          .pipe(mapDispatchError(command));
        agentQueued = [...read.values()].some((message) => agentSenderKey(message) === senderKey);
      }
      if (agentQueued) {
        dispatchMode = { type: "queue_after_active" };
      }
    }
    // An explicit restart that Stop reached has only its start left, so it
    // queues behind the stopping run like any other start.
    if (
      dispatchMode.type === "restart_active" &&
      (yield* stopReachedRun(command, command.threadId, dispatchMode.targetRunId))
    ) {
      dispatchMode = { type: "start_immediately" };
    }
    // A scheduled steer-or-start send never stops, restarts or skips the turn it would join.
    // Decided under the thread lock, so a request or model switch since the scheduler's read counts.
    const unattended = command.scheduledTaskId !== undefined && command.deliveryIntent === "auto";
    if (
      unattended &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") &&
      !unattendedSteerAllowed(
        projection,
        dispatchMode.targetRunId,
        modelSelection,
        command.attachments.length > 0,
      )
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    const freshContext = command.freshContext === true;
    // A result is asked of one whole turn, so a send that declares one never joins a running turn.
    // A run that continues one cut short still owes that run's result.
    const continuedRunId =
      command.restartContinuationOfRunId ??
      command.usageLimitContinuationOfRunId ??
      command.failoverContinuationOfRunId ??
      command.manualContinuationOfRunId;
    const outputSchema =
      command.outputSchema ??
      (continuedRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === continuedRunId)?.outputSchema);
    const schemaProblem =
      command.outputSchema === undefined
        ? null
        : outputRequestProblem(command.outputSchema, command);
    if (schemaProblem !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: schemaProblem,
      });
    }
    const output = outputSchema === undefined ? {} : { outputSchema };
    if (
      (freshContext || command.outputSchema !== undefined) &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    let queuedRunStop:
      | { readonly runId: RunId; readonly reason: string; readonly skipsHeldQueue?: true }
      | undefined;
    if (goalCommand !== null) {
      // A goal command never joins a running turn. One that starts or ends goal
      // work stops the run and goes first in the queue; the rest wait. A send
      // that asked to be queued (no delivery intent) only queues, and a run
      // that is only finishing or running background work is never stopped.
      const resolvedMode = dispatchMode;
      const target =
        resolvedMode.type === "steer_active" || resolvedMode.type === "restart_active"
          ? projection.runs.find((run) => run.id === resolvedMode.targetRunId)
          : resolvedMode.type === "queue_after_active" && command.deliveryIntent !== undefined
            ? projection.runs.findLast(isLiveRun)
            : undefined;
      if (target !== undefined) {
        const goal = projection.providerThreads.find(
          (candidate) => candidate.id === target.providerThreadId,
        )?.goal;
        const targetMessage = projection.messages.find(
          (message) => message.id === target.userMessageId,
        );
        if (
          !unattended &&
          isLiveRun(target) &&
          goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
          (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
          !(yield* stopReachedRun(command, command.threadId, target.id))
        ) {
          queuedRunStop = { runId: target.id, reason: "Stopped to apply /goal" };
        }
        dispatchMode = { type: "queue_after_active" };
      }
    }
    if (
      command.notification !== undefined &&
      (command.createdBy !== "agent" ||
        (command.creationSource !== "server" && command.creationSource !== "provider") ||
        (dispatchMode.type !== "queue_after_active" &&
          !(
            command.restartContinuationOfRunId !== undefined &&
            dispatchMode.type === "start_immediately"
          )))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Notifications must be server- or provider-created queued messages.",
      });
    }
    let delegatedCompletion: OrchestrationV2ConversationMessage["delegatedCompletion"] | undefined;
    let reopenedFromRunId: RunId | undefined;
    let existingWakeMessage: OrchestrationV2ConversationMessage | undefined;
    if (command.delegatedCompletion !== undefined) {
      const requestedCompletion = command.delegatedCompletion;
      if (
        command.createdBy !== "agent" ||
        command.creationSource !== "server" ||
        dispatchMode.type !== "queue_after_active"
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Delegated completion delivery must be a server-created queued message.",
        });
      }
      const parentRun = projection.runs.find(
        (candidate) => candidate.id === requestedCompletion.parentRunId,
      );
      const delivery = parentRun?.delegatedCompletion?.delivery;
      existingWakeMessage = projection.messages.find(
        (candidate) => candidate.id === command.messageId,
      );
      if (
        parentRun?.delegatedCompletion?.disposition !== "open" ||
        delivery === null ||
        delivery === undefined ||
        delivery.generation !== requestedCompletion.generation ||
        delivery.messageId !== command.messageId ||
        (existingWakeMessage !== undefined &&
          // A result its run still holds unread moves on while that run's turn goes on.
          unreadNotice === undefined &&
          // A declined steer follow-up falls back to the queue it was dispatched from.
          command.steerFollowUpOfRunId === undefined &&
          !isUndeliveredMailboxSteer(projection, command.messageId))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Delegated completion delivery is no longer dispatchable.",
        });
      }
      reopenedFromRunId = delivery.reopenedFromRunId ?? existingWakeMessage?.runId ?? undefined;
      delegatedCompletion = {
        parentRunId: requestedCompletion.parentRunId,
        generation: delivery.generation,
        taskIds: delivery.taskIds,
      };
    }
    // A steer that switches provider needs a new turn. A provider that cannot restart its
    // turn for new input takes it after the turn, like a provider that cannot steer at all.
    // An explicit steer that Stop reached still fails below.
    if (dispatchMode.type === "steer_active" && command.modelSelection !== undefined) {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      if (
        target !== undefined &&
        isActiveRun(target) &&
        target.providerInstanceId !== command.modelSelection.instanceId &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // Before the provider session starts, the adapter's capabilities stand in for its own.
        const turns =
          providerTurnCapabilities(projection, target) ??
          (yield* providerAdapters.get(target.providerInstanceId).pipe(
            Effect.flatMap((adapter) => adapter.getCapabilities()),
            mapDispatchError(command),
          )).turns;
        if (providerSwitchWaitsForTurn(turns)) {
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    // A provider that can stop a turn but not restart it with new input runs a
    // restart as the next turn: first in the queue, with the running turn stopped.
    if (dispatchMode.type === "restart_active" && !isNativeMaintenanceCommand(command)) {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      const providerSessionId = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      )?.providerSessionId;
      const turns = projection.providerSessions.find((session) => session.id === providerSessionId)
        ?.capabilities.turns;
      const targetMessage = projection.messages.find(
        (message) => message.id === target?.userMessageId,
      );
      if (
        target?.status === "running" &&
        turns !== undefined &&
        turns.supportsInterrupt &&
        turns.supportsQueuedMessages &&
        !turns.supportsSteeringByInterruptRestart &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // The restart replaces the stopped turn, so an older held queue does not hold it.
        queuedRunStop = {
          runId: target.id,
          reason: "Stopped to send a new message",
          skipsHeldQueue: true,
        };
        dispatchMode = { type: "queue_after_active" };
      }
    }
    // Deliver background results to a running goal under the thread lock so it
    // can act on them before it ends. Never interrupt or restart a turn for one.
    const noticeKind = command.notification?.source.kind;
    const goalNotice =
      command.creationSource === "server" &&
      (noticeKind === "command" ||
        (command.notification?.source.kind === "monitor" &&
          command.notification.source.pullRequest !== undefined));
    if (
      !freshContext &&
      // Steering refuses a command, so a notice that reads like one stays queued.
      !isSlashCommand(command) &&
      (delegatedCompletion !== undefined
        ? delegatedCompletion.taskIds.every(
            (id) =>
              projection.subagents.find((task) => task.id === id)?.completionWake === "always",
          )
        : noticeKind === "delegated_task" || goalNotice)
    ) {
      const active = projection.runs.find((run) => run.status === "running");
      const providerThread = projection.providerThreads.find(
        (row) => row.id === active?.providerThreadId,
      );
      const activeTurn = projection.providerTurns.find(
        (turn) => turn.runAttemptId === active?.activeAttemptId && turn.status === "running",
      );
      const activeMessage = projection.messages.find(
        (message) => message.id === active?.userMessageId,
      );
      if (
        active !== undefined &&
        activeTurn !== undefined &&
        // The turn that declined this notice, or still holds it unread, would lose it again.
        command.steerFollowUpOfRunId !== active.id &&
        unreadNotice?.runId !== active.id &&
        // A follow-up whose turn a restart cancelled stays held for a person.
        projection.runs.find((run) => run.id === command.steerFollowUpOfRunId)?.status !==
          "cancelled" &&
        providerThread?.providerSessionId != null &&
        (!goalNotice || providerThread.goal?.status === "active") &&
        (activeMessage === undefined || !isNativeMaintenanceCommand(activeMessage)) &&
        // A scheduled fresh session and the main conversation never read each other's results.
        runInWokenConversation(
          projection,
          { delegatedCompletion, notification: command.notification },
          active,
        )
      ) {
        const session = yield* providerSessions
          .get(providerThread.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isSome(session) &&
          session.value.providerSession.capabilities.turns.supportsActiveSteering &&
          session.value.providerSession.capabilities.turns.activeSteeringInterruptsTools !== true &&
          !(yield* stopReachedRun(command, command.threadId, active.id)) &&
          // A steer aborts a compaction; only a goal's background notice is worth that.
          (goalNotice ||
            !(yield* compactionHoldsSteer(projection, active).pipe(mapDispatchError(command))))
        ) {
          dispatchMode = { type: "steer_active", targetRunId: active.id };
        }
      }
    }
    const notification =
      command.manualContinuationOfRunId === undefined
        ? command.notification
        : {
            source: { kind: "system" as const },
            outcome: "updated" as const,
            summary: "Resumed thread",
          };
    const dispatchText =
      command.manualContinuationOfRunId !== undefined
        ? ""
        : delegatedCompletion === undefined
          ? command.text
          : delegatedCompletionWakeDetail(delegatedCompletion.taskIds, projection.subagents);
    const sourcePlanProjection =
      command.sourcePlanRef === undefined
        ? null
        : yield* getProjectionWithPendingEvents(command.sourcePlanRef.threadId, events);
    const sourcePlanArtifact =
      command.sourcePlanRef === undefined
        ? undefined
        : yield* projectionStore
            .getPlan(command.sourcePlanRef.threadId, command.sourcePlanRef.planId)
            .pipe(mapDispatchError(command));
    const sourcePlan = sourcePlanArtifact?.kind === "proposed_plan" ? sourcePlanArtifact : null;
    if (command.sourcePlanRef !== undefined && sourcePlan === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Proposed plan ${command.sourcePlanRef.planId} does not exist on thread ${command.sourcePlanRef.threadId}.`,
      });
    }
    if (
      sourcePlanProjection !== null &&
      sourcePlanProjection.thread.projectId !== projection.thread.projectId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Proposed plan ${command.sourcePlanRef?.planId} belongs to a different project.`,
      });
    }
    if (sourcePlan !== null && sourcePlan.status !== "active") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Proposed plan ${sourcePlan.id} is not active.`,
      });
    }
    const completeSourcePlan = (occurredAt: DateTime.Utc) =>
      sourcePlan === null
        ? Effect.void
        : emit(
            events,
            command,
          )({
            type: "plan.updated",
            threadId: sourcePlan.threadId,
            ...(sourcePlan.runId === null ? {} : { runId: sourcePlan.runId }),
            nodeId: sourcePlan.nodeId,
            occurredAt,
            payload: { ...sourcePlan, status: "completed" },
          });

    let steerWhenReadyRunId: RunId | undefined;
    if (dispatchMode.type === "steer_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      if (
        (target?.status === "preparing" ||
          target?.status === "starting" ||
          (target?.status === "running" &&
            (!projection.providerTurns.some(
              (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
            ) ||
              // A notice cannot be promoted once queued, so it is never held for a compaction.
              (notification === undefined &&
                delegatedCompletion === undefined &&
                (yield* compactionHoldsSteer(projection, target).pipe(
                  mapDispatchError(command),
                )))))) &&
        !(yield* stopReachedRun(command, command.threadId, target.id))
      ) {
        // Such a caller's message waits for its own turn instead.
        if (yield* limitForbidsParkedSteer) {
          dispatchMode = { type: "queue_after_active" };
        } else {
          const adapter = yield* providerAdapters
            .get(target.providerInstanceId)
            .pipe(mapDispatchError(command));
          const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
          yield* commandPolicy
            .decideSteeringExecution({
              commandId: command.commandId,
              threadId: command.threadId,
              providerInstanceId: target.providerInstanceId,
              capabilities,
            })
            .pipe(mapDispatchError(command));
          yield* ensureSteeringMessage(command, command);
          steerWhenReadyRunId = target.id;
          dispatchMode = { type: "queue_after_active" };
        }
      }
    }
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
      const incomingSteer = { ...command, delegatedCompletion };
      yield* dispatchSteerIntoRun({
        command,
        events,
        effects,
        projection,
        modelSelection:
          delegatedCompletion === undefined && notification === undefined
            ? modelSelection
            : (projection.runs.find((run) => run.id === dispatchMode.targetRunId)?.modelSelection ??
              modelSelection),
        delegatedCompletion,
        ...(notification === undefined ? {} : { notification }),
        targetRunId: dispatchMode.targetRunId,
        messageId: command.messageId,
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        ...(command.modelSelection === undefined &&
        !followsCurrentConversation(incomingSteer) &&
        !isBufferedProviderNotification(incomingSteer)
          ? { followsThreadSelection: true as const }
          : {}),
        forceRestart: dispatchMode.type === "restart_active",
      });
      return;
    }

    const ordinal = nextRunOrdinal(projection);
    const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
    // A resume continues the session of the run it resumes, which need not be the latest updated.
    const resumedRun =
      command.manualContinuationOfRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === command.manualContinuationOfRunId);
    const resumedRunProviderThreadId = resumedRun?.providerThreadId;
    const activeProviderThread =
      projection.providerThreads.find((candidate) => candidate.id === resumedRunProviderThreadId) ??
      dispatchProviderThread(
        projection,
        { delegatedCompletion, notification },
        freshContext,
        contextBoundary,
      );
    // Resumed, or woken by a delegated task's completion, on another provider, a scheduled fresh
    // session moves to a provider thread of its own, as a steer does, so its output stays out of
    // the main conversation.
    const resumedSessionStart =
      resumedRun === undefined
        ? wokenSessionStart(projection, { delegatedCompletion, notification }, activeProviderThread)
        : scheduledConversationStart(projection, resumedRun);
    const activeRun = projection.runs.find(isActiveRun);
    // Messages after failed or stopped worktree setup must wait for a worktree,
    // rather than start in the project checkout.
    const latestRun = latestExecutedRun(projection.runs);
    const worktreeMissingRun =
      activeRun === undefined &&
      (dispatchMode.type === "queue_after_active" || dispatchMode.type === "start_immediately") &&
      (latestRun?.status === "failed" || latestRun?.status === "interrupted") &&
      latestRun.startedAt === null &&
      latestRun.workspacePreparation?.type === "worktree" &&
      projection.thread.worktreePath === null
        ? latestRun
        : undefined;
    // A delegated wake reopened from a provider-failed host run waits behind the same failed-run
    // hold as an unaccepted unread steer, rather than starting a fresh turn on an idle thread.
    const failedHostRun =
      activeRun === undefined &&
      reopenedFromRunId !== undefined &&
      command.steerFollowUpOfRunId === undefined &&
      command.steerMissedRunId === undefined &&
      dispatchMode.type === "queue_after_active" &&
      latestRun?.id === reopenedFromRunId &&
      latestRun.status === "failed" &&
      latestRun.providerInstanceId === modelSelection.instanceId
        ? (() => {
            const failureClass = latestRootProviderFailure(latestRun, projection.turnItems)?.class;
            return failureClass !== undefined && failureClass !== "validation_error"
              ? latestRun
              : undefined;
          })()
        : undefined;
    const steerMissedRun =
      command.steerMissedRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === command.steerMissedRunId);
    // A launch without a message prepares its worktree with no run to queue behind; a message
    // now would start in the project checkout and lose its turn when the worktree is bound, or
    // start in the bound worktree before its blocking setup script finishes.
    if (
      activeRun === undefined &&
      worktreeMissingRun === undefined &&
      (dispatchMode.type === "queue_after_active" || dispatchMode.type === "start_immediately") &&
      (yield* worktreeSetupTracker.workspaceIsHeld(command.threadId))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is still preparing its worktree. Send the message once its worktree is set up.`,
      });
    }
    // A steer whose run already ended still keeps its place in the queue.
    const steerFollowUpSource =
      command.steerFollowUpOfRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
    const steerSource = steerMissedRun ?? steerFollowUpSource;
    const stopReachedSteerSource =
      steerSource !== undefined &&
      (yield* stopReachedRun(command, command.threadId, steerSource.id));
    // A steer that missed a failed or stopped turn waits held for the user.
    // One that missed a completed turn starts the next.
    const steerMissedHeld =
      steerMissedRun !== undefined &&
      (dispatchMode.type === "queue_after_active" || stopReachedSteerSource);
    const queueBehindRun =
      activeRun ??
      worktreeMissingRun ??
      failedHostRun ??
      (steerMissedHeld ? steerMissedRun : undefined) ??
      steerFollowUpSource;
    // Fork and merge-back context belongs to the main conversation, not a resumed schedule.
    const pendingMergeBackTransfers =
      resumedSessionStart === undefined ? pendingMergeBackTransfersForThread(projection) : [];
    const startsOrQueuesRun =
      dispatchMode.type === "defer_start" ||
      dispatchMode.type === "start_immediately" ||
      dispatchMode.type === "queue_after_active";
    const shouldQueue = queueBehindRun !== undefined && startsOrQueuesRun;
    // An explicit pick queued ahead reaches the thread only when its run starts. A goal or
    // restart command that stops the active run goes first, so nothing queued applies before it.
    // Buffered provider wakes drain output their own provider already produced.
    const incomingMessage = { ...command, delegatedCompletion };
    // A message that names no model runs on the thread's pick when it starts, not a copy from now.
    const followsThreadSelection =
      command.modelSelection === undefined &&
      (command.scheduledTaskId !== undefined ||
        (shouldQueue &&
          !followsCurrentConversation(incomingMessage) &&
          !isBufferedProviderNotification(incomingMessage)));
    if (
      shouldQueue &&
      // A steer whose run ended keeps the thread's selection, as it did before it queued.
      queueBehindRun !== steerFollowUpSource &&
      steerWhenReadyRunId === undefined &&
      command.modelSelection === undefined &&
      queuedRunStop === undefined &&
      !followsCurrentConversation(incomingMessage) &&
      !isBufferedProviderNotification(incomingMessage)
    ) {
      modelSelection = queueTailModelSelection(projection);
    }
    yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
    // Client messages resume held queues; server continuations and scheduled tasks do not.
    // Provider failure or usage limits re-hold the queue.
    const worktreeSetupUnresolved = worktreeSetupPending(projection);
    const sentByUserFromClient =
      steerWhenReadyRunId === undefined &&
      command.steerFollowUpOfRunId === undefined &&
      !steerMissedHeld &&
      command.createdBy === "user" &&
      (command.creationSource === "web" || command.creationSource === "mobile") &&
      command.scheduledTaskId === undefined;
    const heldRunsToRelease =
      sentByUserFromClient && startsOrQueuesRun && !worktreeSetupUnresolved
        ? projection.runs.filter((run) => run.status === "queued" && run.queueHeld === true)
        : [];
    const releasedAt = yield* DateTime.now;
    for (const held of heldRunsToRelease) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: command.threadId,
        runId: held.id,
        providerInstanceId: held.providerInstanceId,
        occurredAt: releasedAt,
        payload: { ...held, queueHeld: false },
      });
    }
    const existingSteerCreatedAt = (
      steerSourceRunId === undefined
        ? existingWakeMessage
        : projection.messages.find(
            (candidate) =>
              candidate.id === command.messageId && candidate.runId === steerSourceRunId,
          )
    )?.createdAt;
    if (shouldQueue) {
      if (pendingMergeBackTransfers.length > 0) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} has a pending merge-back transfer; queued merge-back consumption is not implemented yet.`,
        });
      }
      const queueProviderThread =
        activeProviderThread ??
        projection.providerThreads.find(
          (candidate) => candidate.id === queueBehindRun.providerThreadId,
        );
      if (queueProviderThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Active run ${queueBehindRun.id} has no provider thread for queued dispatch.`,
        });
      }
      const now = yield* DateTime.now;
      const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
      const queuedContinuationKey =
        providerAdapters.getMetadata !== undefined
          ? yield* providerAdapters.getMetadata(modelSelection.instanceId).pipe(
              Effect.map((meta) => meta.continuationKey),
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
      const targetProviderThread = freshContext
        ? undefined
        : modelSelection.instanceId === queueProviderThread.providerInstanceId &&
            isCompatibleContinuationKey(queueProviderThread.continuationKey, queuedContinuationKey)
          ? queueProviderThread
          : sessionProviderThreadForProvider(
              projection,
              modelSelection.instanceId,
              resumedSessionStart,
              undefined,
              queuedContinuationKey,
            );
      const queuedAdapter = yield* providerAdapters
        .get(modelSelection.instanceId)
        .pipe(mapDispatchError(command));
      const selectedProviderSession =
        targetProviderThread?.providerSessionId === null ||
        targetProviderThread?.providerSessionId === undefined
          ? undefined
          : projection.providerSessions.find(
              (candidate) => candidate.id === targetProviderThread.providerSessionId,
            );
      const queuedCapabilities =
        selectedProviderSession?.capabilities ??
        (yield* queuedAdapter.getCapabilities().pipe(mapDispatchError(command)));
      yield* mapDispatchError(command)(
        commandPolicy.ensureQueuedMessages({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities: queuedCapabilities,
        }),
      );
      const queuedProviderThread: OrchestrationV2ProviderThread = targetProviderThread ?? {
        // Queue delivery can re-derive this reservation after an upgrade or downgrade.
        id: idAllocator.derive.providerThread({
          driver: queuedAdapter.driver,
          nativeThreadId: `pending:${runId}`,
        }),
        driver: queuedAdapter.driver,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId: null,
        appThreadId: command.threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        ...(queuedContinuationKey === undefined ? {} : { continuationKey: queuedContinuationKey }),
        createdAt: now,
        updatedAt: now,
      };
      const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
      const rootNodeId = idAllocator.derive.rootNode({ runId });
      const checkpointScope =
        queueBehindRun.status === "preparing" || worktreeMissingRun !== undefined
          ? null
          : yield* resolveCheckpointCwd(projection.thread, modelSelection).pipe(
              Effect.flatMap((cwd) =>
                checkpointService.prepareRootRunScope({
                  threadId: command.threadId,
                  runId,
                  rootNodeId,
                  providerThreadId: queuedProviderThread.id,
                  cwd:
                    cwd ??
                    selectedProviderSession?.cwd ??
                    projection.thread.worktreePath ??
                    process.cwd(),
                  createdAt: now,
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
      const queueIsHeld = projection.runs.some(
        (candidate) => candidate.status === "queued" && candidate.queueHeld === true,
      );
      // Buffered wakes need an Onicode run for output the CLI already started producing.
      // Stop still holds wakes that arrive before the active run settles.
      const wakeSkipsHold =
        !worktreeSetupUnresolved &&
        activeRun !== undefined &&
        queueIsHeld &&
        command.createdBy === "agent" &&
        command.creationSource === "provider" &&
        !(yield* stopReachedRun(command, command.threadId, activeRun.id));
      // Stop holds the runs queued when it lands. Any steer or notice its run hands back after
      // Stop waits held with the queue until the user chooses Send now or Resume.
      const noticeFollowsStop = steerFollowUpSource !== undefined && stopReachedSteerSource;
      let steerFollowUpQueuePosition: number | undefined;
      if (command.steerFollowUpAfterMessageIds !== undefined) {
        const ahead = new Set(command.steerFollowUpAfterMessageIds);
        steerFollowUpQueuePosition =
          Math.max(
            0,
            ...projection.runs
              .filter(
                (candidate) => candidate.status === "queued" && ahead.has(candidate.userMessageId),
              )
              .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
          ) + 1;
      } else if (command.steerFollowUpAfterRunOrdinal !== undefined) {
        const afterRunOrdinal = command.steerFollowUpAfterRunOrdinal;
        const steerOrdinal =
          // A notice's item is a notification, which the command projection leaves out.
          (
            projection.turnItems.find(
              (item) => item.type === "user_message" && item.messageId === command.messageId,
            ) ?? unreadNotice
          )?.ordinal ?? -1;
        // A message queued then that went back to the queue, as a promotion its turn never read
        // does, has a newer run.
        const earlierRunMessageIds = new Set(
          projection.runs.flatMap((candidate) =>
            candidate.ordinal <= afterRunOrdinal && candidate.userMessageId !== command.messageId
              ? [candidate.userMessageId]
              : [],
          ),
        );
        // Earlier declined steers have newer runs but retain their original turn-item ordinals.
        const earlierSteerMessageIds = new Set(
          projection.turnItems.flatMap((item) =>
            item.type === "user_message" && item.ordinal < steerOrdinal ? [item.messageId] : [],
          ),
        );
        // So do the run's earlier notices queued again. Their items name no message.
        const earlierNoticeItemIds = new Set(
          sourceNotices.flatMap((item) => (item.ordinal < steerOrdinal ? [item.id] : [])),
        );
        steerFollowUpQueuePosition =
          Math.max(
            0,
            ...projection.runs
              .filter(
                (candidate) =>
                  candidate.status === "queued" &&
                  (candidate.ordinal <= afterRunOrdinal ||
                    earlierRunMessageIds.has(candidate.userMessageId) ||
                    earlierSteerMessageIds.has(candidate.userMessageId) ||
                    earlierNoticeItemIds.has(
                      idAllocator.derive.userTurnItem({ messageId: candidate.userMessageId }),
                    )),
              )
              .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
          ) + 1;
      }
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: queuedProviderThread.id,
        userMessageId: command.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: "queued",
        ...(command.explicitQueue === true ? { explicitQueue: true as const } : {}),
        ...(steerWhenReadyRunId === undefined ? {} : { steerWhenReadyRunId }),
        // A restart cancels its run; nobody knows whether the provider read the steer, so a person decides.
        ...(worktreeMissingRun !== undefined ||
        failedHostRun !== undefined ||
        steerMissedHeld ||
        steerFollowUpSource?.status === "cancelled" ||
        noticeFollowsStop ||
        (steerWhenReadyRunId === undefined &&
          heldRunsToRelease.length === 0 &&
          queueIsHeld &&
          !wakeSkipsHold &&
          queuedRunStop?.skipsHeldQueue !== true)
          ? { queueHeld: true }
          : {}),
        queuePosition:
          queuedRunStop !== undefined
            ? 1
            : (steerFollowUpQueuePosition ??
              Math.max(
                0,
                ...projection.runs
                  .filter((candidate) => candidate.status === "queued")
                  .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
              ) + 1),
        requestedAt: existingSteerCreatedAt ?? now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
        ...(command.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
        ...(command.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
        ...(command.usageLimitContinuationOfRunId === undefined
          ? {}
          : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
        ...(command.failoverContinuationOfRunId === undefined
          ? {}
          : { failoverContinuationOfRunId: command.failoverContinuationOfRunId }),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...(freshContext ? { freshContext: true } : {}),
        ...output,
      };
      const attempt: OrchestrationV2RunAttempt = {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId: queuedProviderThread.id,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      };
      const rootNode: OrchestrationV2ExecutionNode = {
        id: rootNodeId,
        threadId: command.threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId: queuedProviderThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: checkpointScope?.id ?? null,
        startedAt: null,
        completedAt: null,
      };
      const message: OrchestrationV2ConversationMessage = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        ...(followsThreadSelection ? { followsThreadSelection: true as const } : {}),
        id: command.messageId,
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        streaming: false,
        createdAt: existingSteerCreatedAt ?? now,
        updatedAt: now,
        ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
        ...(notification === undefined ? {} : { notification }),
      };
      const emitEvent = emit(events, command);
      if (targetProviderThread === undefined) {
        yield* emitEvent({
          type: "provider-thread.updated",
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: queuedProviderThread,
        });
      }
      yield* emitEvent({
        type: "run.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: run,
      });
      if (steerFollowUpQueuePosition !== undefined) {
        for (const queued of projection.runs) {
          if (
            queued.status !== "queued" ||
            (queued.queuePosition ?? queued.ordinal) < steerFollowUpQueuePosition
          )
            continue;
          yield* emitEvent({
            type: "run.updated",
            threadId: command.threadId,
            runId: queued.id,
            providerInstanceId: queued.providerInstanceId,
            occurredAt: now,
            payload: {
              ...queued,
              ...(heldRunsToRelease.includes(queued) ? { queueHeld: false } : {}),
              queuePosition: (queued.queuePosition ?? queued.ordinal) + 1,
            },
          });
        }
      }
      yield* completeSourcePlan(now);
      yield* emitEvent({
        type: "run-attempt.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: attempt,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: rootNode,
      });
      if (checkpointScope !== null) {
        yield* emitEvent({
          type: "checkpoint-scope.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: checkpointScope,
        });
      }
      yield* emitEvent({
        type: "message.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: message,
      });
      const existingItem = projection.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === command.messageId,
      );
      if (existingItem?.type === "user_message") {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...existingItem,
            runId,
            nodeId: rootNodeId,
            providerThreadId: queuedProviderThread.id,
            providerTurnId: null,
            inputIntent: "queued_turn",
            status: "pending",
            startedAt: null,
            completedAt: null,
            updatedAt: now,
          },
        });
      }
      yield* retireUnreadNotice;
      if (queuedRunStop !== undefined) {
        return yield* stopRunForQueuedCommand({
          command,
          events,
          effects,
          projection: yield* getProjectionWithPendingEvents(command.threadId, events),
          queuedRunId: runId,
          targetRunId: queuedRunStop.runId,
          reason: queuedRunStop.reason,
          now,
        });
      }
      return;
    }
    // A scheduled fresh run is a side conversation, so it must not drop the fork's context.
    const supersedesForkTransfer = freshContext && command.scheduledTaskId === undefined;
    const pendingForkTransfer =
      supersedesForkTransfer || resumedSessionStart !== undefined
        ? undefined
        : pendingForkTransferForThread(projection);
    const pendingMergeBackSourceThreadIds = new Set(
      pendingMergeBackTransfers.map((transfer) => transfer.sourceThreadId),
    );
    if (pendingMergeBackSourceThreadIds.size > 1) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} has pending merge-back transfers from multiple forks.`,
      });
    }
    const pendingMergeBackTransfer = latestContextTransfer(pendingMergeBackTransfers);
    const supersededMergeBackTransfers = pendingMergeBackTransfers.filter(
      (transfer) => transfer.id !== pendingMergeBackTransfer?.id,
    );
    const now = yield* DateTime.now;
    // Pre-flight pool routing + Cold-Cache/Epoch Snap-Back for existing idle Auto threads.
    // Skip newly created / defer_start threads because launch/delegation already routed them.
    let preflightAccountRouting = command.accountRouting;
    const createdInThisCommand = (yield* Ref.get(events)).some(
      (stored) => stored.type === "thread.created" && stored.threadId === command.threadId,
    );
    const isExplicitDifferentInstanceOverride =
      command.modelSelection !== undefined &&
      command.modelSelection.instanceId !== projection.thread.providerInstanceId &&
      command.accountRouting?.mode !== "auto";
    const eligibleForPreflightRouting =
      Option.isSome(poolRouterOption) &&
      !createdInThisCommand &&
      dispatchMode.type !== "defer_start" &&
      continuedRunId === undefined &&
      !isNativeMaintenanceCommand(command) &&
      command.continuationProviderThreadId === undefined &&
      command.accountRouting !== null &&
      command.accountRouting?.mode !== "pinned" &&
      !isExplicitDifferentInstanceOverride &&
      (command.accountRouting?.mode === "auto" ||
        projection.thread.accountRouting?.mode === "auto") &&
      !projection.providerThreads.some((providerThread) =>
        backgroundWorkHoldsCompletion(providerThread.pendingBackgroundTasks ?? []),
      ) &&
      !projection.runtimeRequests.some((request) => request.status === "pending");
    if (eligibleForPreflightRouting) {
      const activeRunsByInstance = yield* projectionStore
        .countActiveRunsByProviderInstance()
        .pipe(Effect.orElseSucceed(() => undefined));
      const cacheSignals = threadPromptCacheSignals(projection);
      const effectiveRouting = command.accountRouting ?? projection.thread.accountRouting;
      const routedTurn = yield* poolRouterOption.value
        .selectForNextTurn({
          threadId: command.threadId,
          modelSelection,
          accountRouting: effectiveRouting,
          projectId: projection.thread.projectId,
          activeRunsByInstance,
          ...cacheSignals,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (routedTurn !== null) {
        preflightReservation.id = routedTurn.reservationId;
        if (routedTurn.switched) {
          modelSelection = routedTurn.modelSelection;
        }
        if (routedTurn.accountRouting !== undefined) {
          preflightAccountRouting = routedTurn.accountRouting;
        }
      }
    }
    const nextAccountRouting = resolveNextAccountRouting(
      projection.thread.accountRouting,
      preflightAccountRouting,
      projection.thread.providerInstanceId,
      modelSelection.instanceId,
    );
    if (
      !modelSelectionsEqual(projection.thread.modelSelection, modelSelection) ||
      projection.thread.providerInstanceId !== modelSelection.instanceId ||
      !accountRoutingsEqual(projection.thread.accountRouting, nextAccountRouting)
    ) {
      yield* emit(
        events,
        command,
      )({
        type:
          projection.thread.providerInstanceId === modelSelection.instanceId
            ? "thread.model-selection-updated"
            : "thread.provider-switched",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          ...(nextAccountRouting === undefined ? {} : { accountRouting: nextAccountRouting }),
          updatedAt: now,
        },
      });
    }
    if (
      freshContext &&
      (pendingForkTransfer !== undefined || pendingMergeBackTransfer !== undefined)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          pendingMergeBackTransfer !== undefined
            ? "Send a message without /clear to apply the merged context first."
            : "A fresh session can't start while a fork or merge is still being applied.",
      });
    }
    const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
    const latestCompletedRun = projection.runs.findLast((run) => run.status === "completed");
    const readLegacyImportItems = () =>
      projection.thread.historyOrigin === "v1_import" &&
      contextBoundary === 0 &&
      resumedSessionStart === undefined
        ? readHandoffItems(command.threadId, [null])
        : Effect.succeed([]);
    const targetContinuationKey =
      providerAdapters.getMetadata !== undefined
        ? yield* providerAdapters.getMetadata(modelSelection.instanceId).pipe(
            Effect.map((meta) => meta.continuationKey),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    const continuationKeyChanged =
      activeProviderThread !== undefined &&
      activeProviderThread.continuationKey !== undefined &&
      targetContinuationKey !== undefined &&
      activeProviderThread.continuationKey !== targetContinuationKey;
    const isProviderSwitch =
      activeProviderThread !== undefined &&
      (activeProviderThread.providerInstanceId !== modelSelection.instanceId ||
        continuationKeyChanged);
    // Account overlays share native history. Selection commands may already
    // have updated the app thread, so classify against the native thread's owner.
    const providerSwitchPlan = isProviderSwitch
      ? yield* providerSwitchService
          .plan({
            projection: {
              ...projection,
              thread: {
                ...projection.thread,
                modelSelection: {
                  ...projection.thread.modelSelection,
                  instanceId: activeProviderThread.providerInstanceId,
                },
              },
            },
            targetModelSelection: modelSelection,
          })
          .pipe(mapDispatchError(command))
      : null;
    const canResumeAcrossInstances =
      !freshContext &&
      isProviderSwitch &&
      activeProviderThread.nativeThreadRef !== null &&
      providerSwitchPlan?.transition.type === "restart_and_resume";
    const releasableSessions = uniqueSessions([
      ...projection.providerSessions.filter(
        (session) =>
          providerSwitchPlan?.releaseProviderSessionIds.includes(session.id) &&
          session.status !== "stopped" &&
          session.status !== "error",
      ),
      ...(freshContext ? sessionsReleasedByFreshContext(projection, activeProviderThread) : []),
    ]);
    const sessionsToDetach: Array<OrchestrationV2ProviderSession> = [];
    for (const detaching of releasableSessions) {
      if (yield* sessionHasBackgroundWork(detaching, projection.providerThreads)) {
        // A schedule has nobody to wait or press Stop; like a queued fresh start, leave it running.
        if (freshContext && command.scheduledTaskId !== undefined) continue;
        // A handoff starts its own session, so the busy one stays up, as for a queued handoff.
        if (!freshContext && providerSwitchPlan?.transition.type !== "restart_and_resume") {
          continue;
        }
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: freshContext
            ? "The current session is still running background agents or commands, and a fresh session would end them. Wait for them to finish, or press Stop, then send the message again."
            : "The previous provider is still running background agents or commands, and switching would end them. Wait for them to finish, or press Stop, then send the message again.",
        });
      }
      sessionsToDetach.push(detaching);
    }

    if (
      pendingForkTransfer === undefined &&
      pendingMergeBackTransfer === undefined &&
      (!isProviderSwitch || freshContext)
    ) {
      const reusableProviderThread = freshContext ? undefined : activeProviderThread;
      const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: modelSelection.instanceId,
              cause,
            }),
        ),
      );
      const providerSessionId =
        reusableProviderThread?.providerSessionId ??
        (yield* mapDispatchError(command)(
          providerSessionIdFor({
            adapter,
            providerInstanceId: modelSelection.instanceId,
            threadId: command.threadId,
          }),
        ));
      const providerThreadId =
        reusableProviderThread?.id ??
        idAllocator.derive.pendingProviderThread({ driver: adapter.driver, attemptId });
      const legacyImportCandidateItems =
        projection.thread.historyOrigin === "v1_import" &&
        !(activeProviderThread !== undefined && activeProviderThread.nativeThreadRef !== null) &&
        latestCompletedRun === undefined
          ? yield* readLegacyImportItems()
          : [];
      const legacyImportHandoff = shouldPrepareLegacyImportHandoff({
        hasNativeHistory:
          activeProviderThread !== undefined && activeProviderThread.nativeThreadRef !== null,
        historyOrigin: projection.thread.historyOrigin,
        hasCompletedRun: latestCompletedRun !== undefined,
        legacyImportItemCount: legacyImportCandidateItems.length,
      })
        ? yield* contextHandoffService
            .prepareLegacyImport({
              threadId: command.threadId,
              targetRunId: runId,
              toProviderThreadId: providerThreadId,
              toProviderInstanceId: modelSelection.instanceId,
              items: legacyImportCandidateItems,
              createdAt: now,
            })
            .pipe(mapDispatchError(command))
        : null;
      const providerThread: OrchestrationV2ProviderThread =
        reusableProviderThread === undefined
          ? {
              id: providerThreadId,
              driver: adapter.driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId,
              appThreadId: command.threadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "not_loaded",
              firstRunOrdinal: ordinal,
              lastRunOrdinal: ordinal,
              handoffIds: legacyImportHandoff === null ? [] : [legacyImportHandoff.id],
              forkedFrom: null,
              ...(targetContinuationKey === undefined
                ? {}
                : { continuationKey: targetContinuationKey }),
              createdAt: now,
              updatedAt: now,
            }
          : {
              ...reusableProviderThread,
              providerSessionId,
              lastRunOrdinal: ordinal,
              handoffIds: appendContextHandoffId(
                reusableProviderThread.handoffIds,
                legacyImportHandoff?.id ?? null,
              ),
              ...(reusableProviderThread.continuationKey === undefined &&
              targetContinuationKey !== undefined
                ? { continuationKey: targetContinuationKey }
                : {}),
              updatedAt: now,
            };
      const checkpointScope =
        dispatchMode.type === "defer_start"
          ? null
          : yield* resolveCheckpointCwd(projection.thread, modelSelection).pipe(
              mapDispatchError(command),
              Effect.flatMap((cwd) =>
                checkpointService.prepareRootRunScope({
                  threadId: command.threadId,
                  runId,
                  rootNodeId,
                  providerThreadId,
                  cwd: cwd ?? projection.thread.worktreePath ?? process.cwd(),
                  createdAt: now,
                }),
              ),
              mapDispatchError(command),
            );
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: command.threadId,
        ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: command.messageId,
        rootNodeId,
        activeAttemptId: attemptId,
        status: dispatchMode.type === "defer_start" ? "preparing" : "starting",
        queuePosition: null,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: legacyImportHandoff?.id ?? null,
        ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
        ...(command.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
        ...(command.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
        ...(command.usageLimitContinuationOfRunId === undefined
          ? {}
          : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
        ...(command.failoverContinuationOfRunId === undefined
          ? {}
          : { failoverContinuationOfRunId: command.failoverContinuationOfRunId }),
        ...(dispatchMode.type === "defer_start" && dispatchMode.workspaceStrategy !== undefined
          ? { workspacePreparation: dispatchMode.workspaceStrategy }
          : {}),
        ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
        ...wakeWorkStartedAt(projection, command),
        ...(freshContext ? { freshContext: true } : {}),
        ...output,
      };
      const attempt: OrchestrationV2RunAttempt = {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      };
      const rootNode: OrchestrationV2ExecutionNode = {
        id: rootNodeId,
        threadId: command.threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: checkpointScope?.id ?? null,
        startedAt: null,
        completedAt: null,
      };
      const message: OrchestrationV2ConversationMessage = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        ...(followsThreadSelection ? { followsThreadSelection: true as const } : {}),
        id: command.messageId,
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        streaming: false,
        createdAt: existingSteerCreatedAt ?? now,
        updatedAt: now,
        ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
        ...(notification === undefined ? {} : { notification }),
      };
      const turnItem: OrchestrationV2TurnItem = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        ...(command.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: command.scheduledTaskId }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
        id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId: command.messageId,
        inputIntent: "turn_start",
        text: dispatchText,
        ...(command.context ? { context: command.context } : {}),
        attachments: command.attachments,
        ...(freshContext ? { freshContext: true } : {}),
        ...(run.contextHandoffId === null ? modelSwitchSince(projection, modelSelection) : {}),
      };
      const preparationTurnItem: OrchestrationV2TurnItem | null =
        dispatchMode.type === "defer_start"
          ? {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: adapter.driver,
                nativeItemId: `workspace-preparation:${runId}`,
              }),
              threadId: command.threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: turnItem.ordinal + 1,
              status: "running",
              title: WORKSPACE_PREPARATION_INPUT,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "command_execution",
              input: WORKSPACE_PREPARATION_INPUT,
            }
          : null;
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: adapter.driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: providerThread,
      });
      if (legacyImportHandoff !== null) {
        yield* emitEvent({
          type: "context-handoff.updated",
          threadId: command.threadId,
          runId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: legacyImportHandoff,
        });
      }
      yield* emitEvent({
        type: "run.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: run,
      });
      yield* completeSourcePlan(now);
      const supersededForkTransfer = supersedesForkTransfer
        ? pendingForkTransferForThread(projection)
        : undefined;
      if (supersededForkTransfer !== undefined) {
        yield* emitEvent(
          forkTransferSupersededEvent(
            supersededForkTransfer,
            runId,
            modelSelection.instanceId,
            now,
          ),
        );
      }
      yield* emitEvent({
        type: "run-attempt.created",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: attempt,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: rootNode,
      });
      if (checkpointScope !== null) {
        yield* emitEvent({
          type: "checkpoint-scope.created",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: checkpointScope,
        });
      }
      yield* emitEvent({
        type: "message.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: message,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: notificationTurnItem(
          turnItem,
          message,
          yield* notificationTasks(command.threadId, message, projection.subagents),
        ),
      });
      if (preparationTurnItem !== null) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: preparationTurnItem,
        });
      }
      for (const session of sessionsToDetach) {
        if (session.id === providerSessionId) continue;
        yield* emitEvent({
          type: "provider-session.detached",
          threadId: command.threadId,
          driver: session.driver,
          providerInstanceId: session.providerInstanceId,
          occurredAt: now,
          payload: {
            providerSessionId: session.id,
            detachedAt: now,
            reason: FRESH_CONTEXT_DETACH_REASON,
          },
        });
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-session.detach",
              providerSessionId: session.id,
              detail: FRESH_CONTEXT_DETACH_REASON,
            },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }
      const pendingEffect = {
        id: `effect:${command.commandId}:provider-turn.start:${runId}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: { type: "provider-turn.start", runId },
      } satisfies PendingOrchestrationEffectV2;
      if (dispatchMode.type !== "defer_start") {
        yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
      }
      if (preflightReservation.id !== undefined && Option.isSome(poolRouterOption)) {
        yield* poolRouterOption.value
          .bindReservationToRun(preflightReservation.id, runId)
          .pipe(Effect.ignore);
        preflightReservation.bound = true;
      }
      if (command.restartContinuationOfRunId === undefined) {
        return {
          effectTypes: ["provider-runtime.continue"] as const,
          reason: `Superseded by message ${command.messageId} (run ${runId}).`,
        } satisfies {
          readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
          readonly reason: string;
        };
      }
      return undefined;
    }
    const sourceProjection =
      pendingForkTransfer === undefined
        ? null
        : yield* projectionStore
            .getThreadRecords(pendingForkTransfer.sourceThreadId, [
              "runs",
              "attempts",
              "providerThreads",
              "providerTurns",
              "providerSessions",
            ])
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProjectionError({
                    threadId: pendingForkTransfer.sourceThreadId,
                    cause,
                  }),
              ),
            );
    const sideChatFork =
      pendingForkTransfer !== undefined && projection.thread.lineage.sideChat === true;
    // A side chat never carries what the parent's fresh session discarded.
    const sideChatParentContext = {
      runs: sourceProjection?.runs ?? [],
      providerThreads: sourceProjection?.providerThreads ?? [],
      turnItems:
        !sideChatFork || sourceProjection === null
          ? []
          : yield* readFreshRunUserMessages(
              projectionStore,
              sourceProjection.thread.id,
              sourceProjection.runs,
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProjectionError({
                    threadId: sourceProjection.thread.id,
                    cause,
                  }),
              ),
            ),
    };
    const sideChatParentBoundary = contextBoundaryOrdinal(sideChatParentContext);
    const anchorRun =
      pendingForkTransfer?.sourcePoint.runId === undefined || sourceProjection === null
        ? null
        : (sourceProjection.runs.find(
            (candidate) => candidate.id === pendingForkTransfer.sourcePoint.runId,
          ) ?? null);
    // The anchor's conversation decides: one from before the parent's fresh session, or a
    // scheduled fresh session's own, is not the main thread the side chat sits beside.
    const anchorProviderThread =
      sourceProjection === null || anchorRun === null
        ? undefined
        : providerThreadForRun(sourceProjection, anchorRun);
    const sideChatAnchorDiscarded =
      sideChatFork &&
      anchorRun !== null &&
      (anchorRun.ordinal < sideChatParentBoundary ||
        (anchorProviderThread !== undefined &&
          providerThreadPredatesBoundary(anchorProviderThread, sideChatParentBoundary)) ||
        scheduledFreshRunOrdinals(sideChatParentContext).has(
          anchorProviderThread?.firstRunOrdinal ?? anchorRun.ordinal,
        ));
    const sourceRun = sideChatAnchorDiscarded ? null : anchorRun;
    const sourceProviderThread =
      sourceProjection === null || sourceRun === null
        ? undefined
        : providerThreadForRun(sourceProjection, sourceRun);
    const sourceProviderTurnId =
      sourceProjection === null || sourceRun === null || sourceRun.activeAttemptId === null
        ? undefined
        : (latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceRun.activeAttemptId)
            ?.id ??
          sourceProjection.attempts.find((candidate) => candidate.id === sourceRun.activeAttemptId)
            ?.providerTurnId ??
          undefined);
    // Opened during the parent's first turn, or anchored where its main thread no longer is: the
    // digest is the whole context.
    const sideChatWithoutSource =
      sideChatFork &&
      (pendingForkTransfer.sourcePoint.runId === undefined || sideChatAnchorDiscarded);
    if (pendingForkTransfer !== undefined) {
      if (!sideChatWithoutSource && (sourceRun === null || sourceProviderThread === undefined)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Pending fork transfer ${pendingForkTransfer.id} has no resolvable source provider thread.`,
        });
      }
      if (pendingForkTransfer.sourceProviderInstanceId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Pending fork transfer ${pendingForkTransfer.id} has no source provider.`,
        });
      }
    }

    const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProviderAdapterError({
            commandId: command.commandId,
            providerInstanceId: modelSelection.instanceId,
            cause,
          }),
      ),
    );
    const targetProviderThread =
      isProviderSwitch && !canResumeAcrossInstances
        ? sessionProviderThreadForProvider(
            projection,
            modelSelection.instanceId,
            resumedSessionStart,
            undefined,
            targetContinuationKey,
          )
        : activeProviderThread !== undefined &&
            isCompatibleContinuationKey(activeProviderThread.continuationKey, targetContinuationKey)
          ? activeProviderThread
          : undefined;
    const providerSessionId =
      (canResumeAcrossInstances ? undefined : targetProviderThread?.providerSessionId) ??
      (yield* mapDispatchError(command)(
        providerSessionIdFor({
          adapter,
          providerInstanceId: modelSelection.instanceId,
          threadId: command.threadId,
        }),
      ));
    const existingProviderSession = projection.providerSessions.find(
      (candidate) => candidate.id === providerSessionId,
    );
    const checkpointCwd = yield* resolveCheckpointCwd(projection.thread, modelSelection).pipe(
      mapDispatchError(command),
    );

    const capabilities = yield* adapter.getCapabilities().pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProviderAdapterError({
            commandId: command.commandId,
            providerInstanceId: modelSelection.instanceId,
            cause,
          }),
      ),
    );
    const sourceRunsAfterFork =
      sourceProjection === null
        ? []
        : sourceProjection.runs.filter(
            (candidate) => sourceRun === null || candidate.ordinal > sourceRun.ordinal,
          );
    const sourceProviderTurn = sourceProjection?.providerTurns.find(
      (turn) => turn.id === sourceProviderTurnId,
    );
    // A fork from the provider thread's newest turn forks the session head, which every native fork supports.
    const rolledBackRunIds = new Set(
      sourceRunsAfterFork.filter((run) => run.status === "rolled_back").map((run) => run.id),
    );
    const forkFromSpecificTurn =
      sourceProviderTurn === undefined
        ? sourceRunsAfterFork.length > 0
        : (sourceProjection?.providerTurns.some(
            (turn) =>
              turn.providerThreadId === sourceProviderTurn.providerThreadId &&
              turn.ordinal > sourceProviderTurn.ordinal &&
              !sourceProjection.attempts.some(
                (attempt) =>
                  attempt.id === turn.runAttemptId && rolledBackRunIds.has(attempt.runId),
              ),
          ) ?? false);
    // Agents can advertise native forks only when a session negotiates them.
    const forkCapabilities =
      sourceProjection?.providerSessions.find(
        (session) =>
          session.id === sourceProviderThread?.providerSessionId &&
          session.providerInstanceId === modelSelection.instanceId,
      )?.capabilities ?? capabilities;
    // Without truncation, rolling back a later run swaps in an empty native session.
    const sourceSessionLostForkHistory =
      !forkCapabilities.checkpointing.providerCanRollbackConversation &&
      sourceRunsAfterFork.some((run) => run.status === "rolled_back");
    const forkExecution =
      pendingForkTransfer === undefined || sourceRun === null
        ? null
        : yield* mapDispatchError(command)(
            commandPolicy.decideForkExecution({
              commandId: command.commandId,
              threadId: command.threadId,
              providerInstanceId: modelSelection.instanceId,
              capabilities: forkCapabilities,
              sameProvider:
                pendingForkTransfer.sourceProviderInstanceId === modelSelection.instanceId &&
                isCompatibleContinuationKey(
                  sourceProviderThread?.continuationKey,
                  targetContinuationKey,
                ),
              hasStrongNativeSource:
                sourceProviderThread?.nativeThreadRef?.strength === "strong" &&
                !sourceSessionLostForkHistory,
              hasNativeTurnBoundary: sourceProviderTurn?.nativeTurnRef != null,
              sourceRunStatus: sourceRun.status,
              fromSpecificTurn: forkFromSpecificTurn,
              sourceBusy: sourceRunsAfterFork.some(isActiveRun),
            }),
          );
    const canResolveForkNatively = forkExecution === "native_fork";
    const requiresPortableFork = forkExecution === "portable_context";

    if (canResolveForkNatively) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureNativeFork({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities: forkCapabilities,
          fromSpecificTurn: forkFromSpecificTurn,
        }),
      );
    }

    const ensuredProviderThread: OrchestrationV2ProviderThread =
      targetProviderThread === undefined
        ? {
            id: idAllocator.derive.pendingProviderThread({ driver: adapter.driver, attemptId }),
            driver: adapter.driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            appThreadId: command.threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "not_loaded",
            firstRunOrdinal: (isProviderSwitch ? resumedSessionStart : undefined) ?? ordinal,
            lastRunOrdinal: ordinal,
            handoffIds: [],
            forkedFrom:
              canResolveForkNatively && sourceProviderThread !== undefined
                ? {
                    providerThreadId: sourceProviderThread.id,
                    ...(sourceProviderTurnId === undefined
                      ? {}
                      : { providerTurnId: sourceProviderTurnId }),
                  }
                : null,
            ...(targetContinuationKey === undefined
              ? {}
              : { continuationKey: targetContinuationKey }),
            createdAt: now,
            updatedAt: now,
          }
        : {
            ...targetProviderThread,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            ...(targetProviderThread.continuationKey === undefined &&
            targetContinuationKey !== undefined
              ? { continuationKey: targetContinuationKey }
              : {}),
            updatedAt: now,
          };
    const portableForkItems =
      !requiresPortableFork || sourceProjection === null || sourceRun === null
        ? []
        : yield* readForkHistoryItems(
            projectionStore,
            sourceProjection,
            sourceRun,
            projection.thread,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: sourceProjection.thread.id, cause }),
            ),
          );
    const portableForkHandoff =
      !requiresPortableFork ||
      pendingForkTransfer === undefined ||
      sourceProjection === null ||
      sourceRun === null
        ? null
        : yield* contextHandoffService
            .prepareProviderHandoff({
              threadId: command.threadId,
              sourceThreadId: sourceProjection.thread.id,
              targetRunId: runId,
              transferId: pendingForkTransfer.id,
              fromProviderThreadIds:
                sourceProviderThread === undefined ? [] : [sourceProviderThread.id],
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId: sourceRun.providerInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, portableForkItems),
              strategy: "full_thread_summary",
              items: portableForkItems,
              runs: sourceProjection.runs,
              createdAt: now,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
    // Without a source run the digest covers the parent's whole history: inherited fork rows
    // first, so the cap truncates them first, then imported and run items.
    const sideChatParentRunIds = [
      // Queued messages have not reached the main thread yet.
      ...sourceRunsAfterFork
        .filter(
          (run) =>
            run.status !== "queued" &&
            run.status !== "rolled_back" &&
            run.ordinal >= sideChatParentBoundary,
        )
        .map((run) => run.id),
      ...(sourceRun === null &&
      sideChatParentBoundary === 0 &&
      sourceProjection?.thread.historyOrigin === "v1_import"
        ? [null]
        : []),
    ];
    const sideChatInherited =
      sideChatFork &&
      sourceProjection !== null &&
      sideChatWithoutSource &&
      sideChatParentBoundary === 0
        ? yield* readInheritedItems(sourceProjection.thread, true)
        : undefined;
    const sideChatSideRunIds = new Set([
      ...sideConversationRunIds(sideChatParentContext, sourceRun),
      ...(sideChatInherited?.sideRunIds ?? []),
    ]);
    const sideChatDigest =
      !sideChatFork || sourceProjection === null
        ? []
        : yield* readSideChatDigest(
            projectionStore,
            sourceProjection,
            sideChatParentRunIds,
            sideChatSideRunIds,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: sourceProjection.thread.id, cause }),
            ),
          );
    // The framing note goes in even when the parent has no activity after the fork point.
    const sideChatContextHandoff =
      !sideChatFork || pendingForkTransfer === undefined || sourceProjection === null
        ? null
        : yield* contextHandoffService
            .prepareSideChatContext({
              threadId: command.threadId,
              parentThreadId: sourceProjection.thread.id,
              targetRunId: runId,
              transferId: pendingForkTransfer.id,
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId:
                pendingForkTransfer.sourceProviderInstanceId ?? modelSelection.instanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(sourceProjection, [
                ...(sideChatInherited?.items ?? []),
                ...sideChatDigest,
              ]),
              parentItems: [...(sideChatInherited?.items ?? []), ...sideChatDigest],
              sideConversationRunIds: sideChatSideRunIds,
              createdAt: now,
            })
            .pipe(mapDispatchError(command));
    const requiresFullProviderSwitchContext =
      isProviderSwitch && pendingMergeBackTransfer !== undefined;
    const targetLastCompletedRun =
      targetProviderThread === undefined
        ? undefined
        : lastDeliveredRunForProviderThread(projection, targetProviderThread.id);
    const resumedSessionRunIds =
      resumedRun === undefined || resumedSessionStart === undefined
        ? undefined
        : conversationRuns(projection, resumedRun).runIds;
    const conversationHandoffRuns =
      !isProviderSwitch || canResumeAcrossInstances
        ? []
        : handoffRuns(projection, activeProviderThread).filter(
            (run) => resumedSessionRunIds?.has(run.id) ?? true,
          );
    const latestHandoffRun = conversationHandoffRuns.at(-1);
    const providerSwitchCoveredRuns =
      !isProviderSwitch || canResumeAcrossInstances || latestHandoffRun === undefined
        ? []
        : conversationHandoffRuns.filter(
            (run) =>
              run.ordinal >= (resumedSessionStart ?? contextBoundary) &&
              run.ordinal >
                (requiresFullProviderSwitchContext ? 0 : (targetLastCompletedRun?.ordinal ?? 0)) &&
              run.ordinal <= latestHandoffRun.ordinal,
          );
    const providerSwitchNeedsFullContext =
      targetProviderThread === undefined ||
      targetProviderThread.nativeThreadRef === null ||
      requiresFullProviderSwitchContext;
    const providerSwitchInheritedItems =
      isProviderSwitch &&
      !canResumeAcrossInstances &&
      providerSwitchNeedsFullContext &&
      contextBoundary === 0 &&
      resumedSessionStart === undefined &&
      (providerSwitchCoveredRuns.length > 0 || pendingForkTransfer === undefined)
        ? (yield* readInheritedItems(projection.thread)).items
        : [];
    const hasProviderSwitchHistory =
      providerSwitchCoveredRuns.length > 0 || providerSwitchInheritedItems.length > 0;
    const providerSwitchFromProviderInstanceId =
      providerSwitchCoveredRuns.length > 0
        ? latestHandoffRun?.providerInstanceId
        : activeProviderThread?.providerInstanceId;
    const providerSwitchItems = !hasProviderSwitchHistory
      ? []
      : [
          ...providerSwitchInheritedItems,
          ...(latestCompletedRun !== undefined &&
          providerSwitchNeedsFullContext &&
          resumedSessionRunIds === undefined
            ? yield* readLegacyImportItems()
            : []),
          ...(providerSwitchCoveredRuns.length === 0
            ? []
            : yield* readProviderSwitchItems(
                command.threadId,
                providerSwitchCoveredRuns.map((run) => run.id),
              )),
        ];
    const providerSwitchTransferId =
      !hasProviderSwitchHistory || providerSwitchFromProviderInstanceId === undefined
        ? null
        : yield* mapDispatchError(command)(
            idAllocator.allocate.contextTransfer({
              sourceThreadId: command.threadId,
              targetThreadId: command.threadId,
              type: "provider_handoff",
            }),
          );
    if (providerSwitchTransferId !== null) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureContextHandoff({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          strategy: providerSwitchNeedsFullContext ? "full_thread_summary" : "delta_context",
        }),
      );
    }
    const providerSwitchHandoff =
      providerSwitchTransferId === null || providerSwitchFromProviderInstanceId === undefined
        ? null
        : yield* contextHandoffService
            .prepareProviderHandoff({
              threadId: command.threadId,
              targetRunId: runId,
              transferId: providerSwitchTransferId,
              fromProviderThreadIds:
                providerSwitchCoveredRuns.length > 0
                  ? Array.from(
                      new Set(
                        providerSwitchCoveredRuns.flatMap((run) =>
                          run.providerThreadId === null ? [] : [run.providerThreadId],
                        ),
                      ),
                    )
                  : activeProviderThread === undefined
                    ? []
                    : [activeProviderThread.id],
              toProviderThreadId: ensuredProviderThread.id,
              fromProviderInstanceId: providerSwitchFromProviderInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals:
                providerSwitchCoveredRuns.length > 0
                  ? {
                      from: providerSwitchCoveredRuns[0]!.ordinal,
                      to: providerSwitchCoveredRuns.at(-1)!.ordinal,
                    }
                  : { from: 1, to: 1 },
              strategy: providerSwitchNeedsFullContext
                ? "full_thread_summary"
                : "delta_since_target_last_seen",
              items: providerSwitchItems,
              runs: projection.runs,
              createdAt: now,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
    const importSource = legacyImportSource(projection, ensuredProviderThread.id);
    const legacyImportRecoveryItems =
      isProviderSwitch &&
      !canResumeAcrossInstances &&
      ensuredProviderThread.nativeThreadRef === null &&
      latestCompletedRun === undefined &&
      resumedSessionRunIds === undefined
        ? yield* readLegacyImportItems()
        : [];
    const legacyImportRecoveryHandoff =
      legacyImportRecoveryItems.length > 0
        ? yield* contextHandoffService
            .prepareLegacyImport({
              threadId: command.threadId,
              targetRunId: runId,
              fromProviderThreadIds: importSource.providerThreadIds,
              toProviderThreadId: ensuredProviderThread.id,
              toProviderInstanceId: modelSelection.instanceId,
              items: legacyImportRecoveryItems,
              createdAt: now,
            })
            .pipe(mapDispatchError(command))
        : null;
    const providerThread: OrchestrationV2ProviderThread = {
      ...ensuredProviderThread,
      status: ensuredProviderThread.status === "error" ? "error" : "active",
      firstRunOrdinal: ensuredProviderThread.firstRunOrdinal ?? ordinal,
      lastRunOrdinal: ordinal,
      handoffIds: [
        ...ensuredProviderThread.handoffIds,
        ...[
          portableForkHandoff,
          sideChatContextHandoff,
          providerSwitchHandoff,
          legacyImportRecoveryHandoff,
        ].flatMap((handoff) => (handoff === null ? [] : [handoff.id])),
      ],
      updatedAt: now,
    };

    const emitEvent = emit(events, command);
    const mergeBackSourceProjection =
      pendingMergeBackTransfer === undefined
        ? null
        : yield* projectionStore
            .getThreadRecords(pendingMergeBackTransfer.sourceThreadId, [
              "runs",
              "attempts",
              "providerThreads",
              "providerTurns",
            ])
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorProjectionError({
                    threadId: pendingMergeBackTransfer.sourceThreadId,
                    cause,
                  }),
              ),
            );
    const mergeBackSourceRun =
      pendingMergeBackTransfer?.sourcePoint.runId === undefined ||
      mergeBackSourceProjection === null
        ? null
        : (mergeBackSourceProjection.runs.find(
            (candidate) => candidate.id === pendingMergeBackTransfer.sourcePoint.runId,
          ) ?? null);
    if (pendingMergeBackTransfer !== undefined && mergeBackSourceRun === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Pending merge-back transfer ${pendingMergeBackTransfer.id} has no resolvable source run.`,
      });
    }
    const mergeBackSourceProviderThread =
      mergeBackSourceProjection === null || mergeBackSourceRun === null
        ? undefined
        : providerThreadForRun(mergeBackSourceProjection, mergeBackSourceRun);
    if (pendingMergeBackTransfer !== undefined && mergeBackSourceProviderThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Pending merge-back transfer ${pendingMergeBackTransfer.id} has no resolvable source provider thread.`,
      });
    }
    if (pendingMergeBackTransfer !== undefined) {
      yield* mapDispatchError(command)(
        commandPolicy.ensureContextHandoff({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
          strategy: "fork_delta_context",
        }),
      );
    }
    let mergeBackDeltaItems: ReturnType<typeof visibleConversationItems> = [];
    if (mergeBackSourceProjection !== null && mergeBackSourceRun !== null) {
      const sourceThreadId = mergeBackSourceProjection.thread.id;
      const sourceRuns = mergeBackSourceProjection.runs.filter(
        (run) => run.ordinal <= mergeBackSourceRun.ordinal,
      );
      // Everything since the fork's latest /clear merges back, its scheduled sessions too.
      // Fresh runs' prompts alone place it, so rows from before it are never read.
      const conversation = conversationRuns(
        {
          runs: sourceRuns,
          turnItems: yield* readFreshRunUserMessages(
            projectionStore,
            sourceThreadId,
            sourceRuns,
          ).pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: sourceThreadId, cause }),
            ),
          ),
          providerThreads: mergeBackSourceProjection.providerThreads,
        },
        undefined,
        { withScheduledRuns: true },
      );
      const rawItems = yield* readHandoffItems(
        sourceThreadId,
        sourceRuns.flatMap((run) => (conversation.runIds.has(run.id) ? [run.id] : [])),
      );
      mergeBackDeltaItems = visibleConversationItems(
        mergeBackSourceProjection,
        rawItems.filter((item) => item.runId !== null && conversation.runIds.has(item.runId)),
      );
    }
    const mergeBackHandoff =
      pendingMergeBackTransfer === undefined ||
      mergeBackSourceProjection === null ||
      mergeBackSourceRun === null ||
      mergeBackSourceProviderThread === undefined
        ? null
        : yield* contextHandoffService
            .prepareForkDelta({
              sourceThreadId: pendingMergeBackTransfer.sourceThreadId,
              targetThreadId: command.threadId,
              targetRunId: runId,
              transferId: pendingMergeBackTransfer.id,
              fromProviderThreadIds: [mergeBackSourceProviderThread.id],
              toProviderThreadId: providerThread.id,
              fromProviderInstanceId: mergeBackSourceRun.providerInstanceId,
              toProviderInstanceId: modelSelection.instanceId,
              coveredRunOrdinals: visibleDeltaRunOrdinals(
                mergeBackSourceProjection,
                mergeBackDeltaItems,
              ),
              deltaItems: mergeBackDeltaItems,
              createdAt: now,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
    const checkpointScope = yield* checkpointService
      .prepareRootRunScope({
        threadId: command.threadId,
        runId,
        rootNodeId,
        providerThreadId: providerThread.id,
        cwd:
          checkpointCwd ??
          existingProviderSession?.cwd ??
          projection.thread.worktreePath ??
          process.cwd(),
        createdAt: now,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );
    const run: OrchestrationV2Run = {
      id: runId,
      threadId: command.threadId,
      ordinal,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      providerThreadId: providerThread.id,
      userMessageId: command.messageId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "starting",
      queuePosition: null,
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId:
        portableForkHandoff?.id ??
        providerSwitchHandoff?.id ??
        mergeBackHandoff?.id ??
        legacyImportRecoveryHandoff?.id ??
        null,
      ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
      ...(command.restartContinuationOfRunId === undefined
        ? {}
        : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
      ...(command.manualContinuationOfRunId === undefined
        ? {}
        : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
      ...(command.usageLimitContinuationOfRunId === undefined
        ? {}
        : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
      ...(command.failoverContinuationOfRunId === undefined
        ? {}
        : { failoverContinuationOfRunId: command.failoverContinuationOfRunId }),
      ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
      ...wakeWorkStartedAt(projection, command),
      ...output,
    };
    const attempt: OrchestrationV2RunAttempt = {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      reason: "initial",
      status: "pending",
      startedAt: null,
      completedAt: null,
    };
    const rootNode: OrchestrationV2ExecutionNode = {
      id: rootNodeId,
      threadId: command.threadId,
      runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: "pending",
      countsForRun: true,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: checkpointScope.id,
      startedAt: null,
      completedAt: null,
    };
    const message: OrchestrationV2ConversationMessage = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      ...(command.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: command.scheduledTaskId }),
      ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
      ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
      ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
      id: command.messageId,
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      role: "user",
      text: dispatchText,
      ...(command.context ? { context: command.context } : {}),
      attachments: command.attachments,
      streaming: false,
      createdAt: now,
      updatedAt: now,
      ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
      ...(notification === undefined ? {} : { notification }),
    };
    const turnItem: OrchestrationV2TurnItem = {
      createdBy: command.createdBy,
      creationSource: command.creationSource,
      ...(command.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: command.scheduledTaskId }),
      ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
      ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
      ...(command.idleCompaction === undefined ? {} : { idleCompaction: command.idleCompaction }),
      id: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ordinal * 100,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      messageId: command.messageId,
      inputIntent: "turn_start",
      text: dispatchText,
      ...(command.context ? { context: command.context } : {}),
      attachments: command.attachments,
      ...(run.contextHandoffId === null
        ? modelSwitchSince(
            projection,
            modelSelection,
            // Side chats do not show the parent's runs.
            sideChatFork ? undefined : sourceRun?.modelSelection,
          )
        : {}),
    };
    // A side chat's "Context from" divider already marks its copied context.
    const activeHandoff =
      (sideChatFork ? null : portableForkHandoff) ??
      providerSwitchHandoff ??
      mergeBackHandoff ??
      legacyImportRecoveryHandoff;
    const handoffSourceRuns =
      activeHandoff === portableForkHandoff && portableForkHandoff !== null
        ? sourceRun === null
          ? []
          : [sourceRun]
        : activeHandoff === providerSwitchHandoff && providerSwitchHandoff !== null
          ? providerSwitchCoveredRuns
          : mergeBackSourceRun === null
            ? []
            : [mergeBackSourceRun];
    const handoffEndpoints =
      activeHandoff === legacyImportRecoveryHandoff
        ? {
            fromProviderInstanceIds: importSource.instanceIds,
            fromModelSelections: importSource.modelSelections,
          }
        : handoffSourceEndpoints(
            handoffSourceRuns,
            activeHandoff === providerSwitchHandoff ? modelSelection.instanceId : undefined,
          );
    const handoffTurnItem: OrchestrationV2TurnItem | null =
      activeHandoff === null
        ? null
        : buildHandoffTurnItem({
            id: idAllocator.derive.runSignalTurnItem({
              runId,
              signal: `context-handoff:${activeHandoff.id}`,
            }),
            threadId: command.threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: providerThread.id,
            ordinal: ordinal * 100 - 1,
            title:
              activeHandoff === portableForkHandoff
                ? "Fork context"
                : activeHandoff === providerSwitchHandoff
                  ? "Provider handoff"
                  : activeHandoff === mergeBackHandoff
                    ? "Merge-back context"
                    : "Imported context",
            now,
            handoff: activeHandoff,
            fromProviderInstanceIds:
              handoffEndpoints.fromProviderInstanceIds.length > 0
                ? handoffEndpoints.fromProviderInstanceIds
                : providerSwitchHandoff !== null &&
                    providerSwitchFromProviderInstanceId !== undefined
                  ? [providerSwitchFromProviderInstanceId]
                  : [],
            toProviderInstanceId: modelSelection.instanceId,
            fromModelSelections: handoffEndpoints.fromModelSelections,
            toModel: modelSelection.model,
          });
    const nativeForkResolution: OrchestrationV2ContextTransferResolution | null =
      !canResolveForkNatively || providerThread.nativeThreadRef === null
        ? null
        : {
            strategy: "native_fork",
            providerThreadRef: providerThread.nativeThreadRef,
          };
    const portableForkContext =
      portableForkHandoff ?? (sideChatWithoutSource ? sideChatContextHandoff : null);
    const portableForkResolution: OrchestrationV2ContextTransferResolution | null =
      pendingForkTransfer === undefined || portableForkContext === null
        ? null
        : {
            strategy: "portable_context",
            contextHandoffId: portableForkContext.id,
          };
    const mergeBackResolution: OrchestrationV2ContextTransferResolution | null =
      pendingMergeBackTransfer === undefined || mergeBackHandoff === null
        ? null
        : {
            strategy: "fork_delta_context",
            contextHandoffId: mergeBackHandoff.id,
          };

    if (pendingForkTransfer !== undefined && canResolveForkNatively) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingForkTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "pending",
          resolution: null,
          error: null,
          updatedAt: now,
        },
      });
    }
    if (pendingForkTransfer !== undefined && portableForkResolution !== null) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingForkTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "resolved_portable",
          resolution: portableForkResolution,
          error: null,
          updatedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "provider-thread.updated",
      threadId: command.threadId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: providerThread,
    });
    if (portableForkHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: portableForkHandoff,
      });
    }
    if (sideChatContextHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: sideChatContextHandoff,
      });
    }
    if (legacyImportRecoveryHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: legacyImportRecoveryHandoff,
      });
    }
    if (
      providerSwitchTransferId !== null &&
      providerSwitchHandoff !== null &&
      providerSwitchFromProviderInstanceId !== undefined
    ) {
      const transfer: OrchestrationV2ContextTransfer = {
        id: providerSwitchTransferId,
        type: "provider_handoff",
        sourceThreadId: command.threadId,
        targetThreadId: command.threadId,
        sourcePoint:
          providerSwitchCoveredRuns.length > 0 && latestHandoffRun !== undefined
            ? contextSourcePointForRun(projection, latestHandoffRun)
            : { threadId: command.threadId },
        basePoint:
          requiresFullProviderSwitchContext || targetLastCompletedRun === undefined
            ? null
            : contextSourcePointForRun(projection, targetLastCompletedRun),
        sourceProviderInstanceId: providerSwitchFromProviderInstanceId,
        targetProviderInstanceId: modelSelection.instanceId,
        targetRunId: runId,
        status: "consumed",
        resolution: {
          strategy:
            providerSwitchHandoff.strategy === "full_thread_summary"
              ? "portable_context"
              : "delta_context",
          contextHandoffId: providerSwitchHandoff.id,
        },
        createdBy: command.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: transfer,
      });
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: providerSwitchHandoff,
      });
    }
    if (mergeBackHandoff !== null) {
      yield* emitEvent({
        type: "context-handoff.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: mergeBackHandoff,
      });
    }
    for (const supersededTransfer of supersededMergeBackTransfers) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...supersededTransfer,
          status: "superseded",
          error:
            pendingMergeBackTransfer === undefined
              ? "Superseded while consuming merge-back transfer."
              : `Superseded by merge-back transfer ${pendingMergeBackTransfer.id}.`,
          updatedAt: now,
        },
      });
    }
    if (pendingMergeBackTransfer !== undefined && mergeBackResolution !== null) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingMergeBackTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "consumed",
          resolution: mergeBackResolution,
          error: null,
          updatedAt: now,
          consumedAt: now,
        },
      });
    }
    yield* emitEvent({
      type: "run.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: run,
    });
    yield* completeSourcePlan(now);
    yield* emitEvent({
      type: "run-attempt.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: attempt,
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: rootNode,
    });
    yield* emitEvent({
      type: "checkpoint-scope.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: checkpointScope,
    });
    if (handoffTurnItem !== null) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: handoffTurnItem,
      });
    }
    yield* emitEvent({
      type: "message.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: message,
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: notificationTurnItem(
        turnItem,
        message,
        yield* notificationTasks(command.threadId, message, projection.subagents),
      ),
    });
    const forkResolution = nativeForkResolution ?? portableForkResolution;
    if (pendingForkTransfer !== undefined && forkResolution !== null) {
      yield* emitEvent({
        type: "context-transfer.updated",
        threadId: command.threadId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...pendingForkTransfer,
          targetProviderInstanceId: modelSelection.instanceId,
          targetRunId: runId,
          status: "consumed",
          resolution: forkResolution,
          error: null,
          updatedAt: now,
          consumedAt: now,
        },
      });
    }

    const detachDetail = canResumeAcrossInstances
      ? "Provider account changed; continuing the native thread."
      : "Provider or model selection changed.";
    for (const session of sessionsToDetach) {
      yield* emitEvent({
        type: "provider-session.detached",
        threadId: command.threadId,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: {
          providerSessionId: session.id,
          detachedAt: now,
          reason: detachDetail,
        },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-session.detach",
            providerSessionId: session.id,
            detail: detachDetail,
            ...(canResumeAcrossInstances && activeProviderThread.providerSessionId === session.id
              ? { handoffProviderThread: activeProviderThread, handoffRunId: runId }
              : {}),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
    const pendingEffect = {
      id: `effect:${command.commandId}:provider-turn.start:${runId}`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "provider-turn.start", runId },
    } satisfies PendingOrchestrationEffectV2;
    yield* Ref.update(effects, (existing) => [...existing, pendingEffect]);
    if (preflightReservation.id !== undefined && Option.isSome(poolRouterOption)) {
      yield* poolRouterOption.value
        .bindReservationToRun(preflightReservation.id, runId)
        .pipe(Effect.ignore);
      preflightReservation.bound = true;
    }
    if (command.restartContinuationOfRunId === undefined) {
      return {
        effectTypes: ["provider-runtime.continue"] as const,
        reason: `Superseded by message ${command.messageId} (run ${runId}).`,
      } satisfies {
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
    }
    return undefined;
  });

  // A native background subagent keeps working, delegating and running scripts after the latest
  // run settles; code mode admits its scripts by the same rule.
  const backgroundSubagentOutlivesRun = (run: OrchestrationV2Run) =>
    projectionStore.getThreadShell(run.threadId).pipe(
      Effect.map(
        (shell) =>
          shell !== null &&
          shell.archivedAt === null &&
          backgroundSubagentLiveRunId(shell, run.providerInstanceId) === run.id,
      ),
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: run.threadId, cause }),
      ),
    );

  const dispatchDelegatedTaskRequest = Effect.fn("orchestrationV2.dispatch.delegatedTaskRequest")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.request" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const parentProjection = yield* projectionStore
        .getRunProviderRecords(command.parentThreadId, command.parentRunId, command.parentNodeId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      if (
        parentRun === undefined ||
        !(isActiveRun(parentRun) || (yield* backgroundSubagentOutlivesRun(parentRun)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is not active.`,
        });
      }
      if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is stopping.`,
        });
      }
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentNode === undefined ||
        parentNode.runId !== parentRun.id ||
        parentRun.rootNodeId === null
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent node ${command.parentNodeId} is not part of active run ${parentRun.id}.`,
        });
      }

      const targetAdapter = yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: command.modelSelection.instanceId,
              cause,
            }),
        ),
      );

      const now = command.createdAt ?? (yield* DateTime.now);
      const taskNodeId = idAllocator.derive.delegatedTaskNode({
        commandId: command.commandId,
      });
      const childThreadId = idAllocator.derive.delegatedTaskThread({
        commandId: command.commandId,
      });
      const childMessageId = idAllocator.derive.delegatedTaskMessage({
        commandId: command.commandId,
      });
      const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
        commandId: command.commandId,
      });
      const taskTitle = subagentThreadTitle({
        parentTitle: parentProjection.thread.title,
        prompt: command.task,
        ...(command.title === undefined ? {} : { title: command.title }),
        ordinal: (yield* subagentCount(command.parentThreadId)) + 1,
      });
      const childThread: OrchestrationV2AppThread = {
        ...makeSubagentChildThread({
          parentThread: parentProjection.thread,
          childThreadId,
          parentNodeId: taskNodeId,
          activeProviderThreadId: null,
          providerInstanceId: command.modelSelection.instanceId,
          modelSelection: command.modelSelection,
          title: taskTitle,
          now,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
        }),
        runtimeMode: command.runtimeMode,
        interactionMode: command.interactionMode,
        ...(command.accountRouting === undefined ? {} : { accountRouting: command.accountRouting }),
        ...(command.workspaceStrategy === undefined ? {} : { branch: null, worktreePath: null }),
      };
      const task: OrchestrationV2Subagent = {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        origin: "app_owned",
        createdBy: command.createdBy,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: command.task,
        title: command.title ?? null,
        model: command.modelSelection.model,
        modelSelection: command.modelSelection,
        ...(command.completionWake === undefined ? {} : { completionWake: command.completionWake }),
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const taskNode: OrchestrationV2ExecutionNode = {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        rootNodeId: parentRun.rootNodeId,
        kind: "subagent",
        status: "running",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const taskTurnItem: OrchestrationV2TurnItem = {
        id: taskTurnItemId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "running",
        title: command.title ?? taskTitle,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        childThreadId,
        prompt: command.task,
        result: null,
        // Only a waiting delegation leaves the wake to its tool call; the rest run beside the parent.
        ...(command.completionWake === "always" ? { background: true } : {}),
      };
      const emitEvent = emit(events, command);

      yield* emitEvent({
        type: "thread.created",
        threadId: childThreadId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: childThread,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskNode,
      });
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: task,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskTurnItem,
      });

      const childMessageCommand = {
        type: "message.dispatch",
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        commandId: command.commandId,
        threadId: childThreadId,
        senderThreadId: command.parentThreadId,
        messageId: childMessageId,
        text: command.task,
        attachments: [],
        modelSelection: command.modelSelection,
        dispatchMode:
          command.workspaceStrategy === undefined
            ? { type: "start_immediately" }
            : { type: "defer_start", workspaceStrategy: command.workspaceStrategy },
      } satisfies Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
      yield* dispatchMessage(childMessageCommand, events, effects);

      const childProjection = yield* getProjectionWithPendingEvents(childThreadId, events);
      const childRun = childProjection.runs[0];
      if (childRun === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated child thread ${childThreadId} did not create a run.`,
        });
      }
      const spawnTransferId = yield* mapDispatchError(command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: command.parentThreadId,
          targetThreadId: childThreadId,
          type: "subagent_spawn",
        }),
      );
      const spawnTransfer: OrchestrationV2ContextTransfer = {
        id: spawnTransferId,
        type: "subagent_spawn",
        sourceThreadId: command.parentThreadId,
        targetThreadId: childThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(parentProjection, parentRun),
          turnItemId: taskTurnItemId,
        },
        basePoint: null,
        sourceProviderInstanceId: parentRun.providerInstanceId,
        targetProviderInstanceId: command.modelSelection.instanceId,
        targetRunId: childRun.id,
        status: "consumed",
        resolution: null,
        createdBy: command.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: childThreadId,
        runId: childRun.id,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: spawnTransfer,
      });
    },
  );

  const recordSubagentFollowup = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    // A held steer whose turn ended: its message and run were recorded by an earlier command.
    released?: {
      readonly message: OrchestrationV2ThreadProjection["messages"][number];
      readonly run: OrchestrationV2Run;
    },
  ) {
    if (!mayStartSubagentFollowup(command)) return;
    const pending = yield* Ref.get(events);
    const message =
      released?.message ??
      pending
        .flatMap((event) =>
          event.type === "message.updated" && event.payload.id === command.messageId
            ? [event.payload]
            : [],
        )
        .at(-1);
    if (message?.runId == null) return;
    // Only new attempts can own tasks; steers join an existing snapshot that cannot settle newly bound tasks.
    const startsAttempt = pending.some(
      (event) =>
        (event.type === "run.created" && event.payload.id === message.runId) ||
        (event.type === "run-attempt.created" && event.payload.runId === message.runId),
    );
    if (released === undefined && !startsAttempt) return;
    const child = yield* projectionStore.getThread(command.threadId);
    const parentThreadId = child.lineage.parentThreadId;
    // Any thread's send, a sibling's included, is work the parent waits on; a run the child
    // queues for itself continues its current task instead.
    if (
      child.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      (command.notification === undefined &&
        command.createdBy !== "user" &&
        command.usageLimitContinuationOfRunId === undefined &&
        command.senderThreadId === child.id)
    )
      return;
    const run =
      released?.run ??
      pending
        .flatMap((event) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.payload.id === message.runId
            ? [event.payload]
            : [],
        )
        .at(-1) ??
      (yield* projectionStore.getThreadRecords(command.threadId, ["runs"])).runs.find(
        (row) => row.id === message.runId,
      );
    if (run === undefined || run.delegatedTaskId !== undefined) return;
    // A held steer joins the running turn's task, as a direct steer does. It gets a task of
    // its own only once that turn is over and it waits to start one.
    if (run.steerWhenReadyRunId !== undefined) return;
    // A wake continues the follow-up whose run started the held work, else the latest, while it
    // is open, as it continues the original task.
    let latestFollowupId: NodeId | undefined = undefined;
    if (command.notification !== undefined) {
      const records = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "providerThreads"])
        .pipe(mapDispatchError(command));
      const workRunIds = new Set(
        records.providerThreads.flatMap((thread) =>
          (thread.pendingBackgroundTasks ?? []).flatMap((task) =>
            task.runId !== undefined && backgroundWorkHoldsCompletion([task]) ? [task.runId] : [],
          ),
        ),
      );
      const followups = records.runs
        .filter((row) => row.id !== run.id && row.delegatedTaskId !== undefined)
        .toSorted((a, b) => b.ordinal - a.ordinal);
      latestFollowupId = (followups.find((row) => workRunIds.has(row.id)) ?? followups[0])
        ?.delegatedTaskId;
    }
    const parent = yield* projectionStore
      .getThreadRecords(parentThreadId, ["runs", "subagents"], {
        // Every run followUpOwnerRun can pick, so a long parent's history stays unread.
        runStatuses: ["preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
        subagentIds: [
          ...(child.forkedFrom?.type === "node" ? [child.forkedFrom.nodeId] : []),
          ...(latestFollowupId === undefined ? [] : [latestFollowupId]),
        ],
      })
      .pipe(mapDispatchError(command));
    const original = parent.subagents.find(
      (task) =>
        task.origin === "app_owned" &&
        task.childThreadId === child.id &&
        task.id === (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined),
    );
    if (original === undefined || original.result === null) return;
    const openFollowup = parent.subagents.find(
      (task) =>
        task.id === latestFollowupId &&
        task.origin === "app_owned" &&
        task.childThreadId === child.id &&
        task.cancelledRunId === undefined &&
        task.result === null,
    );
    if (openFollowup !== undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: child.id,
        runId: run.id,
        occurredAt: message.createdAt,
        payload: { ...run, delegatedTaskId: openFollowup.id },
      });
      return;
    }
    const owner = followUpOwnerRun(parent.runs);
    if (owner === null || owner.rootNodeId === null) return;
    const ownerRecords = yield* projectionStore
      .getRunProviderRecords(parentThreadId, owner.id, owner.rootNodeId)
      .pipe(mapDispatchError(command));
    const now = message.createdAt;
    const adapter = yield* providerAdapters.get(run.providerInstanceId);
    const taskId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
    const task: OrchestrationV2Subagent = {
      ...original,
      createdBy: command.createdBy,
      driver: adapter.driver,
      id: taskId,
      runId: owner.id,
      parentNodeId: owner.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      providerThreadId: run.providerThreadId,
      model: run.modelSelection.model,
      modelSelection: run.modelSelection,
      prompt: command.text,
      title: child.title,
      completionWake: "always",
      completionDelivery: { state: "pending", observedByRunId: null },
      status: run.status === "queued" ? (run.queueHeld === true ? "idle" : "pending") : "running",
      progress: undefined,
      cancelledRunId: undefined,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: taskId,
      threadId: parentThreadId,
      runId: owner.id,
      parentNodeId: owner.rootNodeId,
      rootNodeId: owner.rootNodeId,
      kind: "subagent",
      status: task.status,
      countsForRun: false,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.delegatedTaskTurnItem({ commandId: command.commandId }),
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      providerThreadId: owner.providerThreadId,
      providerTurnId: providerTurnForRun(ownerRecords, owner)?.id ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* nextTurnItemOrdinal(parent),
      status: task.status,
      title: child.title,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "subagent",
      subagentId: taskId,
      origin: "app_owned",
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      childThreadId: child.id,
      prompt: command.text,
      result: null,
      background: true,
    };
    const emitEvent = emit(events, command);
    // Stop disposed the results owed at the time; a follow-up started after it is owed a wake again.
    // Re-read the owner so a terminal update since `parent` was read is kept.
    const currentOwner =
      owner.delegatedCompletion?.disposition === "stopped"
        ? (yield* projectionStore
            .getThreadRecords(parentThreadId, ["runs"], { runIds: [owner.id] })
            .pipe(mapDispatchError(command))).runs[0]
        : undefined;
    if (currentOwner?.delegatedCompletion?.disposition === "stopped") {
      yield* emitEvent({
        type: "run.updated",
        threadId: parentThreadId,
        runId: currentOwner.id,
        nodeId: owner.rootNodeId,
        providerInstanceId: currentOwner.providerInstanceId,
        occurredAt: now,
        payload: {
          ...currentOwner,
          delegatedCompletion: {
            ...currentOwner.delegatedCompletion,
            disposition: "open",
            reopenedAfterStop: true,
          },
        },
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: child.id,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, delegatedTaskId: taskId },
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: node,
    });
    yield* emitEvent({
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: task,
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: parentThreadId,
      runId: owner.id,
      nodeId: taskId,
      occurredAt: now,
      payload: turnItem,
    });
  });

  /** Lifts the fence from a thread that was moved here; see the command. */
  const dispatchThreadLinkOriginAdopt = Effect.fn("orchestrationV2.dispatch.threadLinkOriginAdopt")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "thread.link-origin.adopt" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { thread } = yield* projectionStore
        .getThreadRecords(command.threadId, [])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (thread.deletedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${thread.id} is deleted.`,
        });
      }
      if (thread.linkOrigin === undefined || thread.linkOrigin.adopted === true) return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: { ...thread, linkOrigin: { ...thread.linkOrigin, adopted: true }, updatedAt: now },
      });
    },
  );

  /** Moves a thread through a handoff to a linked environment; see the command. */
  const dispatchThreadHandoffUpdate = Effect.fn("orchestrationV2.dispatch.threadHandoffUpdate")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "thread.handoff.update" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const thread = projection.thread;
      const reject = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      if (thread.deletedAt !== null) return yield* reject(`Thread ${thread.id} is deleted.`);
      const current = thread.handoff?.state ?? null;
      if (current !== command.expected) {
        return yield* reject(
          current === null
            ? "This thread is not being moved."
            : `This thread's move is ${current}, not ${command.expected ?? "absent"}.`,
        );
      }
      const next = command.handoff?.state ?? null;
      if (
        next === "departing" &&
        projection.runs.some((run) => isActiveRun(run) || run.status === "queued")
      ) {
        return yield* reject("A thread moves only while no turn runs or waits on it.");
      }
      const now = yield* DateTime.now;
      if (command.acceptRequestId !== undefined) {
        const handoff = command.handoff;
        if (handoff?.state !== "pending" && handoff?.state !== "departing") {
          return yield* reject("A move request can only be accepted when starting a move.");
        }
        const request = yield* projectionStore
          .getTurnItem({ threadId: command.threadId, itemId: command.acceptRequestId })
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (request?.type !== "handoff_request" || request.handoffStatus !== "pending") {
          return yield* reject("This request to move the thread was already answered.");
        }
        const run = projection.runs.find((candidate) => candidate.id === request.runId);
        if (run === undefined) return yield* reject("The move request's run no longer exists.");
        yield* emit(
          events,
          command,
        )({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: run.id,
          ...(request.nodeId === null ? {} : { nodeId: request.nodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...request,
            handoffStatus: "accepted",
            status: "completed",
            completedAt: now,
            updatedAt: now,
            acceptedEnvironmentId: handoff.environmentId,
            acceptedLabel: handoff.label,
            acceptedHandoffId: handoff.handoffId,
          },
        });
      }
      // The agent that asked reads its card, not the thread's move.
      const failed = command.handoff?.state === "failed" ? command.handoff : undefined;
      if (failed !== undefined) {
        const { turnItems } = yield* projectionStore
          .getThreadRecords(command.threadId, ["turnItems"], {
            turnItemTypes: ["handoff_request"],
            messageRoles: [],
          })
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        for (const request of turnItems) {
          if (
            request.type !== "handoff_request" ||
            request.handoffStatus !== "accepted" ||
            request.acceptedHandoffId !== failed.handoffId ||
            request.failure !== undefined
          ) {
            continue;
          }
          const run = projection.runs.find((candidate) => candidate.id === request.runId);
          if (run === undefined) continue;
          yield* emit(
            events,
            command,
          )({
            type: "turn-item.updated",
            threadId: command.threadId,
            runId: run.id,
            ...(request.nodeId === null ? {} : { nodeId: request.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...request,
              failure: failed.lastError,
              updatedAt: now,
            },
          });
        }
      }
      const { handoff: _previous, ...rest } = thread;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...rest,
          ...(command.handoff === null ? {} : { handoff: command.handoff }),
          updatedAt: now,
        },
      });
    },
  );

  /**
   * Records a task that runs in a linked environment on its parent: the
   * task, its node and its turn item, as a local delegation does, but no child
   * thread here. The parent's own checks are the local request's.
   */
  const dispatchRemoteDelegatedTaskRequest = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskRequest",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.request" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const parentProjection = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["runs", "providerTurns", "attempts", "subagents"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const parentRun = parentProjection.runs.find(
      (candidate) => candidate.id === command.parentRunId,
    );
    // A follow-up to a finished task there binds as one to a child here does.
    const followsUp = parentProjection.subagents.some(
      (task) =>
        task.result !== null &&
        task.remoteChild?.environmentId === command.remoteChild.environmentId &&
        task.remoteChild.threadId === command.remoteChild.threadId,
    );
    if (
      parentRun === undefined ||
      (followsUp
        ? parentRun.id !== followUpOwnerRun(parentProjection.runs)?.id
        : !(isActiveRun(parentRun) || (yield* backgroundSubagentOutlivesRun(parentRun)))) ||
      parentRun.rootNodeId === null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Parent run ${command.parentRunId} is not active.`,
      });
    }
    if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Parent run ${command.parentRunId} is stopping.`,
      });
    }
    const now = yield* DateTime.now;
    const taskNodeId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
    const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
      commandId: command.commandId,
    });
    const taskTitle = subagentThreadTitle({
      parentTitle: parentProjection.thread.title,
      prompt: command.task,
      ...(command.title === undefined ? {} : { title: command.title }),
      ordinal: (yield* subagentCount(command.parentThreadId)) + 1,
    });
    const common = {
      threadId: command.parentThreadId,
      runId: parentRun.id,
      nodeId: taskNodeId,
      driver: command.driver,
      providerInstanceId: command.modelSelection.instanceId,
      occurredAt: now,
    };
    const status = command.queued === true ? "pending" : "running";
    const emitEvent = emit(events, command);
    yield* emitEvent({
      ...common,
      type: "node.updated",
      payload: {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        rootNodeId: parentRun.rootNodeId,
        kind: "subagent",
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* emitEvent({
      ...common,
      type: "subagent.updated",
      payload: {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: command.driver,
        providerInstanceId: command.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: command.remoteChild,
        nativeTaskRef: null,
        prompt: command.task,
        title: command.title ?? null,
        model: command.modelSelection.model,
        modelSelection: command.modelSelection,
        ...(command.completionWake === undefined ? {} : { completionWake: command.completionWake }),
        status,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      ...common,
      type: "turn-item.updated",
      payload: {
        id: taskTurnItemId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: providerTurnForRun(parentProjection, parentRun)?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status,
        title: command.title ?? taskTitle,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver: command.driver,
        providerInstanceId: command.modelSelection.instanceId,
        childThreadId: null,
        remoteChild: command.remoteChild,
        prompt: command.task,
        result: null,
        ...(command.completionWake === "always" ? { background: true } : {}),
      },
    });
  });

  /**
   * Completes a task that ran in a linked environment: the parent half of
   * `finalizeAppOwnedSubagent`, with the result its thread there ended with.
   * It runs under the parent's lock, so it never interleaves with a wake
   * policy change or a delivery on the same task.
   */
  const dispatchRemoteDelegatedTaskComplete = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskComplete",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.complete" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // Delivery planning reads only this task and the undelivered tasks of the queued delivery;
    // the task's own node and turn item are all it updates besides.
    const parentProjection = yield* projectionStore
      .getThreadRecords(
        command.parentThreadId,
        ["runs", "messages", "subagents", "providerTurns", "nodes", "turnItems"],
        {
          turnItemTypes: ["subagent"],
          messageRoles: ["user"],
          omitSettledSubagents: { except: [command.taskId] },
          nodeIds: [command.taskId],
          turnItemNodeIds: [command.taskId],
        },
      )
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined,
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a remote task of thread ${command.parentThreadId}.`,
      });
    }
    if (
      command.stoppedThere === "stopped" &&
      (command.stopCount ?? 0) !== (task.remoteChild?.stopCount ?? 0)
    )
      return;
    const remoteChild =
      command.stoppedThere === undefined
        ? task.remoteChild
        : { ...task.remoteChild!, stoppedThere: true };
    // The first result stands; a repeated follower report records nothing, which
    // the dispatcher refuses. A stop there after the result is still recorded, but
    // a run that ended by itself does not settle a stop the task here still owes.
    if (task.result !== null) {
      // A Stop or cancel here that lost the race to the result still owes its stop.
      if (command.stoppedThere === undefined) {
        return yield* emitRemoteStopOwed(events, command, task, task.remoteChild!);
      }
      const owesStop =
        task.status === "cancelled" ||
        task.status === "interrupted" ||
        task.remoteChild?.stoppedThere === false;
      if (
        task.remoteChild?.stoppedThere === true ||
        (owesStop && command.stoppedThere !== "stopped")
      )
        return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...task, remoteChild, updatedAt: now },
      });
      return;
    }
    const now = yield* DateTime.now;
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      remoteChild,
      status: command.status,
      result: command.result,
      ...(command.executedModel === undefined ? {} : { executedModel: command.executedModel }),
      completedAt: now,
      updatedAt: now,
    };
    const parentRun =
      task.runId === null
        ? undefined
        : parentProjection.runs.find((candidate) => candidate.id === task.runId);
    const plan = yield* planDelegatedCompletionDelivery({
      parentProjection,
      parentRun,
      task,
      updatedTask,
      now,
    }).pipe(mapDispatchError(command));
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: plan.task,
    });
    for (const event of delegatedCompletionPlanEvents(
      command.parentThreadId,
      plan,
      parentProjection.thread.providerInstanceId,
      now,
    )) {
      yield* emitEvent(event);
    }
    const node = parentProjection.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined) {
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        ...(node.runId === null ? {} : { runId: node.runId }),
        nodeId: node.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...node, status: command.status, completedAt: now },
      });
    }
    const item = parentProjection.turnItems.find(
      (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
    );
    if (item !== undefined) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        driver: task.driver,
        occurredAt: now,
        payload: {
          ...item,
          status: command.status,
          result: command.result,
          completedAt: now,
          updatedAt: now,
        } as OrchestrationV2TurnItem,
      });
    }
  });

  /** Runs a pending remote task: the queued run there that carries it started. */
  const dispatchRemoteDelegatedTaskStart = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskStart",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.start" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const parentProjection = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents", "nodes", "turnItems"], {
        subagentIds: [command.taskId],
        nodeIds: [command.taskId],
        turnItemNodeIds: [command.taskId],
        turnItemTypes: ["subagent"],
      })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined &&
        candidate.status === "pending" &&
        candidate.result === null,
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a pending remote task of thread ${command.parentThreadId}.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: { ...task, status: "running", updatedAt: now },
    });
    const node = parentProjection.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined) {
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        ...(node.runId === null ? {} : { runId: node.runId }),
        nodeId: node.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...node, status: "running" },
      });
    }
    const item = parentProjection.turnItems.find(
      (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
    );
    if (item !== undefined) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        driver: task.driver,
        occurredAt: now,
        payload: { ...item, status: "running", updatedAt: now } as OrchestrationV2TurnItem,
      });
    }
  });

  /**
   * Owes a stop to the thread there of a remote task that already has its
   * result. Only `remoteChild.stoppedThere` changes, so the result and its
   * delivery stand; the follower sends the stop and clears it.
   */
  const dispatchRemoteDelegatedTaskStop = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskStop",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.stop" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { subagents } = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents"], { subagentIds: [command.taskId] })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined &&
        candidate.result !== null,
    );
    if (task?.remoteChild === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not a finished remote task of thread ${command.parentThreadId}.`,
      });
    }
    yield* emitRemoteStopOwed(events, command, task, task.remoteChild);
  });

  const emitRemoteStopOwed = Effect.fn("orchestrationV2.dispatch.remoteStopOwed")(function* (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.complete" | "delegated_task.remote.stop" }
    >,
    task: OrchestrationV2Subagent,
    remoteChild: OrchestrationV2RemoteTaskChild,
  ) {
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: {
        ...task,
        remoteChild: {
          ...remoteChild,
          stoppedThere: false,
          stopCount: (remoteChild.stopCount ?? 0) + 1,
        },
        updatedAt: now,
      },
    });
  });

  // After blocking waits time out, enable later completions to wake the parent.
  // Hold the parent dispatch lock shared with finalization to serialize full-row writes.
  const dispatchDelegatedTaskWakePolicy = Effect.fn(
    "orchestrationV2.dispatch.delegatedTaskWakePolicy",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.wake-policy" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // Delivery planning reads only this task and the undelivered tasks of the queued delivery.
    const parentProjection = yield* projectionStore
      .getThreadRecords(
        command.parentThreadId,
        ["subagents", "runs", "messages", "providerTurns", "turnItems"],
        {
          omitSettledSubagents: { except: [command.taskId] },
          turnItemTypes: ["subagent"],
          turnItemNodeIds: [command.taskId],
        },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.parentThreadId,
              cause,
            }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      });
    }
    if (task.completionWake === command.completionWake) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Delegated task ${command.taskId} already wakes the parent with completionWake ${command.completionWake}.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      completionWake: command.completionWake,
      updatedAt: now,
    };
    // Finalization already planned a delivery for tasks that ended after their parent run;
    // only tasks whose delivery has not yet been claimed/settled need planning here.
    const parentRun =
      task.runId === null
        ? undefined
        : parentProjection.runs.find((candidate) => candidate.id === task.runId);
    const completionPlan =
      command.completionWake === "always" &&
      isTerminalDelegatedTaskStatus(task.status) &&
      parentRun !== undefined &&
      (task.completionDelivery === undefined || task.completionDelivery.state === "pending")
        ? yield* planDelegatedCompletionDelivery({
            parentProjection,
            parentRun,
            task: updatedTask,
            updatedTask,
            now,
          })
        : undefined;
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: completionPlan?.task ?? updatedTask,
    });
    // The wait gave up, so the parent works on beside the task.
    const item = parentProjection.turnItems.find(
      (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
    );
    if (
      command.completionWake === "always" &&
      item?.type === "subagent" &&
      item.background !== true
    ) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        driver: task.driver,
        occurredAt: now,
        payload: { ...item, background: true, updatedAt: now },
      });
    }
    if (completionPlan === undefined) {
      return;
    }
    if (completionPlan.parentRun !== undefined) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.parentThreadId,
        runId: completionPlan.parentRun.id,
        ...(completionPlan.parentRun.rootNodeId === null
          ? {}
          : { nodeId: completionPlan.parentRun.rootNodeId }),
        providerInstanceId: completionPlan.parentRun.providerInstanceId,
        occurredAt: now,
        payload: completionPlan.parentRun,
      });
    }
    if (completionPlan.message !== undefined) {
      yield* emitEvent({
        type: "message.updated",
        threadId: command.parentThreadId,
        ...(completionPlan.message.runId === null ? {} : { runId: completionPlan.message.runId }),
        ...(completionPlan.message.nodeId === null
          ? {}
          : { nodeId: completionPlan.message.nodeId }),
        providerInstanceId:
          completionPlan.parentRun?.providerInstanceId ??
          parentProjection.thread.providerInstanceId,
        occurredAt: now,
        payload: completionPlan.message,
      });
    }
    return completionPlan.parentRun?.id;
  });

  const dispatchCreatedThreadRecord = Effect.fn("orchestrationV2.dispatch.createdThreadRecord")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.created.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const parentProjection = yield* projectionStore
        .getRunProviderRecords(command.parentThreadId, command.parentRunId, command.parentNodeId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.parentThreadId,
                cause,
              }),
          ),
        );
      const targetProjection = yield* projectionStore
        .getThreadRecords(command.targetThreadId, ["runs"], {
          runIds: command.targetRunId === null ? [] : [command.targetRunId],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorProjectionError({
                threadId: command.targetThreadId,
                cause,
              }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentRun === undefined ||
        parentNode === undefined ||
        parentNode.runId !== command.parentRunId ||
        parentRun.rootNodeId !== command.parentNodeId
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent node ${command.parentNodeId} is not the root of run ${command.parentRunId}.`,
        });
      }
      if (parentProjection.thread.projectId !== targetProjection.thread.projectId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Target thread ${command.targetThreadId} belongs to another project.`,
        });
      }
      if (
        command.targetRunId !== null &&
        !targetProjection.runs.some((candidate) => candidate.id === command.targetRunId)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Target run ${command.targetRunId} does not belong to thread ${command.targetThreadId}.`,
        });
      }

      const now = yield* DateTime.now;
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const turnItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.createdThreadTurnItem({ commandId: command.commandId }),
        threadId: command.parentThreadId,
        runId: command.parentRunId,
        nodeId: command.parentNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "completed",
        title: targetProjection.thread.title,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "thread_created",
        targetThreadId: command.targetThreadId,
        targetRunId: command.targetRunId,
        targetProviderInstanceId: targetProjection.thread.modelSelection.instanceId,
        targetModel: targetProjection.thread.modelSelection.model,
      };

      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: command.parentRunId,
        nodeId: command.parentNodeId,
        providerInstanceId: parentRun.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  const dispatchSecretRequestRecord = Effect.fn("orchestrationV2.dispatch.secretRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "secret_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "secret_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} was not found.`,
        });
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      // Only a new card needs its run's current root. A steer restarts the run
      // under a new root, and the card asked before it must still close.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
        });
      }
      if (existing !== undefined && existing.type !== "secret_request") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not a secret request.`,
        });
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Secret request ${command.turnItemId} belongs to another run.`,
        });
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      const unchanged =
        existing !== undefined &&
        (existing.secretStatus !== "pending" ||
          (command.secretStatus === "pending" &&
            command.deferredUntil === existing.deferredUntil &&
            command.brokerRequestId === existing.brokerRequestId &&
            command.signedDescriptorB64 === existing.signedDescriptorB64));
      const pending = command.secretStatus === "pending";
      const turnItem: OrchestrationV2TurnItem = unchanged
        ? existing
        : {
            id: command.turnItemId,
            threadId: command.threadId,
            runId: command.runId,
            nodeId,
            // An update keeps where the card was asked, even after a restart.
            ...(existing === undefined
              ? {
                  providerThreadId: run.providerThreadId,
                  providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
                }
              : {
                  providerThreadId: existing.providerThreadId,
                  providerTurnId: existing.providerTurnId,
                }),
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
            status: pending
              ? "waiting"
              : command.secretStatus === "saved"
                ? "completed"
                : "cancelled",
            title: command.label,
            startedAt: existing?.startedAt ?? now,
            completedAt: pending ? null : now,
            updatedAt: now,
            type: "secret_request",
            label: command.label,
            reason: command.reason,
            ...(command.url === undefined ? {} : { url: command.url }),
            ...(command.placeholder === undefined ? {} : { placeholder: command.placeholder }),
            ...(command.delivery === undefined ? {} : { delivery: command.delivery }),
            ...(command.fields === undefined ? {} : { fields: command.fields }),
            ...(command.brokerRequestId === undefined
              ? {}
              : { brokerRequestId: command.brokerRequestId }),
            ...(command.signedDescriptorB64 === undefined
              ? {}
              : { signedDescriptorB64: command.signedDescriptorB64 }),
            ...(command.targetHosts === undefined ? {} : { targetHosts: command.targetHosts }),
            ...(command.deferredUntil === undefined
              ? {}
              : { deferredUntil: command.deferredUntil }),
            ...(command.grantId === undefined ? {} : { grantId: command.grantId }),
            secretStatus: command.secretStatus,
          };
      if (
        !unchanged &&
        command.secretStatus === "saved" &&
        projection.thread.snoozedUntil != null
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.unsnoozed",
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: { ...projection.thread, snoozedUntil: null, snoozedAt: null, updatedAt: now },
        });
      }
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  /**
   * Opens or closes the card for an upstream server's input request in a background script. The
   * card hangs under the exec's item in the run that launched it, which has usually completed, so
   * neither the run's state nor a provider session gates it.
   */
  const dispatchCodeExecRequestRecord = Effect.fn("orchestrationV2.dispatch.codeExecRequestRecord")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "code_exec_request.record" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs", "turnItems", "nodes"], {
          runIds: [command.runId],
          turnItemRunIds: [command.runId],
          turnItemTypes: ["dynamic_tool", "approval_request"],
          nodeIds: [command.nodeId],
        })
        .pipe(mapDispatchError(command));
      if (projection.thread.deletedAt !== null) return;
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} was not found.`,
        });
      }
      if (run.rootNodeId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} has no root node.`,
        });
      }
      const rootNodeId = run.rootNodeId;
      const request = yield* projectionStore
        .getRuntimeRequest(command.threadId, command.requestId)
        .pipe(mapDispatchError(command));
      const existingItem = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (existingItem !== undefined && existingItem.type !== "approval_request") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not an approval request.`,
        });
      }
      const existingNode = projection.nodes.find((node) => node.id === command.nodeId);
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      if (command.status === "pending") {
        // A retried record finds its card already open.
        if (request !== undefined) return;
        const execItem = projection.turnItems.find(
          (item) =>
            item.type === "dynamic_tool" &&
            item.nativeItemRef?.nativeId === `exec:${command.execId}`,
        );
        const node: OrchestrationV2ExecutionNode = {
          id: command.nodeId,
          threadId: command.threadId,
          runId: command.runId,
          parentNodeId: execItem?.nodeId ?? rootNodeId,
          rootNodeId,
          kind: "approval_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: command.requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        };
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: command.requestId,
          nodeId: command.nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "mcp-elicitation",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: hubExecSessionId(command.execId),
            supportsFeedback: false,
          },
          createdAt: now,
          resolvedAt: null,
        };
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId: command.runId,
          nodeId: command.nodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: node,
        });
        yield* emitEvent({
          type: "runtime-request.updated",
          threadId: command.threadId,
          runId: command.runId,
          nodeId: command.nodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runtimeRequest,
        });
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: command.runId,
          nodeId: command.nodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            id: command.turnItemId,
            threadId: command.threadId,
            runId: command.runId,
            nodeId: command.nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: execItem?.id ?? null,
            ordinal: existingItem?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "approval_request",
            requestId: command.requestId,
            requestKind: "mcp-elicitation",
            prompt: command.prompt,
            appName: command.appName,
            options: command.options,
            ...(command.instructionsProposal === undefined
              ? {}
              : { instructionsProposal: command.instructionsProposal }),
            ...(command.codeMode === undefined ? {} : { codeMode: command.codeMode }),
            ...(command.pushHooksByCwd === undefined
              ? {}
              : { pushHooksByCwd: command.pushHooksByCwd }),
          },
        });
        return;
      }
      if (request === undefined) return;
      const withdrawn =
        command.withdrawsApproval === true &&
        command.status === "expired" &&
        request.status === "resolved" &&
        request.decision === "accept";
      // An answer already resolved it through runtime-request.respond; nothing is left to close.
      if (request.status !== "pending" && !withdrawn) return;
      const closedStatus =
        command.status === "resolved" &&
        command.decision !== "decline" &&
        command.decision !== "cancel"
          ? ("completed" as const)
          : ("cancelled" as const);
      const { decision: _approved, ...unanswered } = request;
      yield* emitEvent({
        type: "runtime-request.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId: request.nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...(withdrawn ? unanswered : request),
          status: command.status,
          resolvedAt: now,
          ...(command.decision === undefined ? {} : { decision: command.decision }),
        },
      });
      if (existingNode !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          runId: command.runId,
          nodeId: existingNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...existingNode, status: closedStatus, completedAt: now },
        });
      }
      if (existingItem !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: command.runId,
          nodeId: command.nodeId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...existingItem, status: closedStatus, completedAt: now, updatedAt: now },
        });
      }
    },
  );

  /** Records or updates the card for a move an agent asked the user to make. */
  const dispatchHandoffRequestRecord = Effect.fn("orchestrationV2.dispatch.handoffRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "handoff_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "handoff_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const fail = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause,
        });
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (
        existing !== undefined &&
        (existing.type !== "handoff_request" || existing.runId !== command.runId)
      ) {
        return yield* fail(
          `Turn item ${command.turnItemId} is not a move request of run ${command.runId}.`,
        );
      }
      // An answered card stays answered, so a late close cannot reopen or relabel it.
      if (existing !== undefined && existing.handoffStatus !== "pending") {
        if (command.handoffStatus === "declined") {
          return yield* fail("This request to move the thread was already answered.");
        }
        return;
      }
      if (existing !== undefined && command.handoffStatus === "pending") return;
      if (run === undefined) return yield* fail(`Run ${command.runId} does not exist.`);
      // Only a new card must sit on the run's current root: a steering restart can replace it.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* fail(`Node ${command.nodeId} is not the root of run ${command.runId}.`);
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      const pending = command.handoffStatus === "pending";
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        ...(nodeId === null ? {} : { nodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: command.turnItemId,
          threadId: command.threadId,
          runId: command.runId,
          nodeId,
          providerThreadId: existing?.providerThreadId ?? run.providerThreadId,
          providerTurnId:
            existing === undefined
              ? (providerTurnForRun(projection, run)?.id ?? null)
              : existing.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
          status: pending
            ? "waiting"
            : command.handoffStatus === "accepted"
              ? "completed"
              : "cancelled",
          title: "Move this thread",
          startedAt: existing?.startedAt ?? now,
          completedAt: pending ? null : now,
          updatedAt: now,
          type: "handoff_request",
          ...(command.environmentId === undefined ? {} : { environmentId: command.environmentId }),
          ...(command.label === undefined ? {} : { label: command.label }),
          ...(command.projectId === undefined ? {} : { projectId: command.projectId }),
          ...(command.continuationPrompt === undefined
            ? {}
            : { continuationPrompt: command.continuationPrompt }),
          handoffStatus: command.handoffStatus,
          ...(command.acceptedEnvironmentId === undefined
            ? {}
            : { acceptedEnvironmentId: command.acceptedEnvironmentId }),
          ...(command.acceptedLabel === undefined ? {} : { acceptedLabel: command.acceptedLabel }),
        },
      });
    },
  );

  /**
   * Records or updates the card for a link an agent asked the user to make.
   * The pairing code goes straight to the link and never through orchestration.
   */
  const dispatchLinkRequestRecord = Effect.fn("orchestrationV2.dispatch.linkRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "link_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "link_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} was not found.`,
        });
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (existing !== undefined && existing.type !== "link_request") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Turn item ${command.turnItemId} is not a link request.`,
        });
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Link request ${command.turnItemId} belongs to another run.`,
        });
      }
      // Only a new card needs its run's current root and a live run. An answer
      // may land long after a steer restarted the run or the run ended, and the
      // link it reports is already made.
      if (existing === undefined && run.rootNodeId !== command.nodeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Node ${command.nodeId} is not the root of run ${command.runId}.`,
        });
      }
      if (
        existing === undefined &&
        (!isActiveRun(run) || (yield* stopReachedRun(command, command.threadId, run.id)))
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not active.`,
        });
      }
      const nodeId = existing?.nodeId ?? command.nodeId;
      const now = yield* DateTime.now;
      // A request is answered once, and a retry finds its card as it was
      // asked: either one records the card unchanged.
      const unchanged =
        existing !== undefined &&
        (existing.linkStatus !== "pending" || command.linkStatus === "pending");
      const pending = command.linkStatus === "pending";
      const {
        type: _type,
        commandId: _commandId,
        turnItemId: _turnItemId,
        answeringTurnItemIds,
        wake,
        ...fields
      } = command;
      const turnItem: OrchestrationV2TurnItem = unchanged
        ? existing
        : {
            ...fields,
            id: command.turnItemId,
            // An update keeps where the card was asked, even after a restart.
            ...(existing === undefined
              ? {
                  providerThreadId: run.providerThreadId,
                  providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
                }
              : {
                  nodeId: existing.nodeId,
                  providerThreadId: existing.providerThreadId,
                  providerTurnId: existing.providerTurnId,
                }),
            nativeItemRef: null,
            parentItemId: null,
            ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
            status: pending
              ? "waiting"
              : command.linkStatus === "linked"
                ? "completed"
                : command.linkStatus === "failed"
                  ? "failed"
                  : "cancelled",
            title: command.label ?? command.url ?? "Link an environment",
            startedAt: existing?.startedAt ?? now,
            completedAt: pending ? null : now,
            updatedAt: now,
            type: "link_request",
          };
      if (!unchanged && command.linkStatus === "linked" && projection.thread.snoozedUntil != null) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.unsnoozed",
          threadId: command.threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: { ...projection.thread, snoozedUntil: null, snoozedAt: null, updatedAt: now },
        });
      }
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
      // The link answers the older cards that asked for the same machine and
      // access. They end without waking anyone: the agent hears this link.
      // A card still being answered stays open for its own answer to end.
      if (!unchanged && command.linkStatus === "linked") {
        for (const item of projection.turnItems) {
          if (
            item.type !== "link_request" ||
            item.linkStatus !== "pending" ||
            item.ordinal >= turnItem.ordinal ||
            answeringTurnItemIds?.includes(item.id) === true ||
            !askedForLinkedMachine(item, command)
          ) {
            continue;
          }
          yield* emit(
            events,
            command,
          )({
            type: "turn-item.updated",
            threadId: command.threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            occurredAt: now,
            payload: {
              ...item,
              status: "cancelled",
              linkStatus: "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          });
        }
      }
      // The agent asked without waiting, so the answer reaches it as a
      // notification: it starts a turn, or follows the one running. Only the
      // answer that closes the card wakes it, and never a closed thread.
      if (
        wake === undefined ||
        unchanged ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null
      ) {
        return;
      }
      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: wake.messageId,
          text: wake.text,
          notification: { ...wake.notification, sourceRunId: run.id },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        events,
        effects,
      );
    },
  );

  /**
   * Records a background script's `exec:` item and its `tool_call` node in the run that launched
   * it, which may have ended long ago. An item that already ended stays as it is, so a late
   * progress refresh never revives a stopped script. Only the end of a completed or failed script
   * wakes the thread, in the same commit.
   */
  const dispatchCodeExecRecord = Effect.fn("Orchestrator.dispatchCodeExecRecord")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "code_exec.record" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "nodes", "turnItems"], {
        runIds: [command.runId],
        nodeIds: [command.nodeId],
        turnItemNodeIds: [command.nodeId],
      })
      .pipe(mapDispatchError(command));
    // A script stopped by the delete can still report its end; the deleted thread keeps nothing.
    if (projection.thread.deletedAt !== null) return;
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    if (run === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was not found.`,
      });
    }
    const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
    if (existing !== undefined && codeExecIdOfTurnItem(existing) !== command.execId) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Turn item ${command.turnItemId} is not script ${command.execId}.`,
      });
    }
    if (existing !== undefined && !isOrchestrationV2WorkActive(existing.status)) return;
    // An archived thread's own items still end; one that starts after the archive is never shown.
    if (existing === undefined && projection.thread.archivedAt !== null) return;
    // Stop ended the items it found; a script launched just before it gets none, and the
    // launcher stops a script whose item fails.
    if (
      existing === undefined &&
      (!(isActiveRun(run) || (yield* backgroundSubagentOutlivesRun(run))) ||
        (yield* stopReachedRun(command, command.threadId, run.id)))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not active.`,
      });
    }
    const providerThreads =
      existing?.nativeItemRef != null || run.providerThreadId === null
        ? []
        : (yield* projectionStore
            .getThreadRecords(command.threadId, ["providerThreads"], {
              providerThreadIds: [run.providerThreadId],
            })
            .pipe(mapDispatchError(command))).providerThreads;
    const driver = existing?.nativeItemRef?.driver ?? providerThreads[0]?.driver;
    if (driver === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} has no provider thread to own script ${command.execId}.`,
      });
    }
    const now = yield* DateTime.now;
    const ended = !isOrchestrationV2WorkActive(command.status);
    const nativeItemRef = {
      driver,
      nativeId: `${CODE_EXEC_NATIVE_ID_PREFIX}${command.execId}`,
      strength: "strong" as const,
    };
    const existingNode = projection.nodes.find((node) => node.id === command.nodeId);
    const node: OrchestrationV2ExecutionNode = {
      id: command.nodeId,
      threadId: command.threadId,
      runId: command.runId,
      parentNodeId: existingNode?.parentNodeId ?? run.rootNodeId,
      rootNodeId: existingNode?.rootNodeId ?? run.rootNodeId ?? command.nodeId,
      kind: "tool_call",
      status: command.status,
      // The run already settled or settles without it: the item holds the thread instead.
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: existingNode?.startedAt ?? now,
      completedAt: ended ? now : null,
    };
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: command.runId,
      nodeId: command.nodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: node,
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: command.runId,
      nodeId: command.nodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: command.turnItemId,
        threadId: command.threadId,
        runId: command.runId,
        nodeId: command.nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef,
        parentItemId: null,
        ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
        status: command.status,
        title: command.title,
        startedAt: existing?.startedAt ?? now,
        completedAt: ended ? now : null,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "run_code",
        input: command.input,
        ...(command.output === undefined ? {} : { output: command.output }),
      },
    });
    if (
      command.wake === undefined ||
      (command.status !== "completed" && command.status !== "failed") ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null
    ) {
      return;
    }
    yield* dispatchMessage(
      {
        type: "message.dispatch",
        commandId: command.commandId,
        threadId: command.threadId,
        messageId: command.wake.messageId,
        text: command.wake.text,
        notification: command.wake.notification,
        attachments: command.wake.attachments ?? [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      },
      events,
      effects,
    );
  });

  /**
   * Ends the thread's active `exec:` items and their nodes, or only `execId`'s, whatever their run
   * or provider. HubExecControl follows the items to stop the scripts, so nothing wakes.
   */
  const endActiveCodeExecs = Effect.fn("Orchestrator.endActiveCodeExecs")(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly threadId: ThreadId;
    readonly now: DateTime.Utc;
    readonly execId?: string;
  }) {
    const { turnItems } = yield* projectionStore
      .getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["dynamic_tool"],
        turnItemStatuses: ["pending", "running", "waiting"],
      })
      .pipe(mapDispatchError(input.command));
    const items = turnItems.filter((item) => {
      const execId = codeExecIdOfTurnItem(item);
      return (
        execId !== undefined &&
        isOrchestrationV2WorkActive(item.status) &&
        (input.execId === undefined || execId === input.execId)
      );
    });
    if (items.length === 0) return;
    const nodeIds = items.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId]));
    const { nodes } =
      nodeIds.length === 0
        ? { nodes: [] }
        : yield* projectionStore
            .getThreadRecords(input.threadId, ["nodes"], { nodeIds })
            .pipe(mapDispatchError(input.command));
    const emitEvent = emit(input.events, input.command);
    for (const item of items) {
      const node = nodes.find((candidate) => candidate.id === item.nodeId);
      if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
        yield* emitEvent({
          type: "node.updated",
          threadId: input.threadId,
          ...(node.runId === null ? {} : { runId: node.runId }),
          nodeId: node.id,
          occurredAt: input.now,
          payload: { ...node, status: "interrupted", completedAt: input.now },
        });
      }
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: input.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        occurredAt: input.now,
        payload: { ...item, status: "interrupted", completedAt: input.now, updatedAt: input.now },
      });
    }
  });

  const dispatchCodeExecStop = Effect.fn("Orchestrator.dispatchCodeExecStop")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "code-exec.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    yield* endActiveCodeExecs({
      command,
      events,
      threadId: command.threadId,
      now: yield* DateTime.now,
      execId: command.execId,
    });
  });

  /**
   * Closes the link cards still waiting for the user. Their agent stopped
   * waiting long ago, so nobody is woken: stopping, settling or archiving the
   * thread means the user is done with it.
   */
  const closePendingLinkRequests = Effect.fn("orchestrationV2.closePendingLinkRequests")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly threadId: ThreadId;
      readonly now: DateTime.Utc;
    }) {
      const { turnItems } = yield* projectionStore
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["link_request"],
          turnItemStatuses: ["waiting"],
          messageRoles: [],
        })
        .pipe(mapDispatchError(input.command));
      for (const item of turnItems) {
        if (item.type !== "link_request" || item.linkStatus !== "pending") continue;
        yield* emit(
          input.events,
          input.command,
        )({
          type: "turn-item.updated",
          threadId: input.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          occurredAt: input.now,
          payload: {
            ...item,
            status: "cancelled",
            linkStatus: "cancelled",
            completedAt: input.now,
            updatedAt: input.now,
          },
        });
      }
    },
  );

  const dispatchRuntimeRequestRespond = Effect.fn("Orchestrator.dispatchRuntimeRequestRespond")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const context = yield* projectionStore
        .getRuntimeResponseContext(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const runtimeRequest = context.request;
      if (runtimeRequest === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Runtime request ${command.requestId} was not found.`,
        });
      }
      if (runtimeRequest.status !== "pending") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Runtime request ${command.requestId} is ${runtimeRequest.status}.`,
        });
      }
      if (runtimeRequest.responseCapability.type === "not_resumable") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: runtimeRequest.responseCapability.reason,
        });
      }
      if (
        command.feedback !== undefined &&
        (runtimeRequest.responseCapability.type !== "live" ||
          !runtimeRequest.responseCapability.supportsFeedback ||
          runtimeRequest.kind === "user_input" ||
          command.decision !== "decline" ||
          !command.feedback.trim())
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Feedback requires a live approval that supports it and a decline decision.",
        });
      }
      const providerSessionId =
        runtimeRequest.responseCapability.type === "live"
          ? runtimeRequest.responseCapability.providerSessionId
          : null;
      if (providerSessionId !== null && (yield* DispatchModeLimit) !== undefined) {
        // The answer goes into the turn that asked, which keeps the modes it started with.
        const live = yield* projectionStore
          .getThreadRecords(command.threadId, ["runs", "attempts"])
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        yield* refuseAboveDispatchModeLimit(
          command,
          command.threadId,
          turnStartedModes(
            live.attempts,
            live.runs.find((run) => run.id === context.node?.runId),
          ),
        );
      }
      const providerSession = context.session;
      // A background script's card answers through HubApprovalRegistry, never a provider session.
      if (
        providerSessionId !== null &&
        providerSession === undefined &&
        hubExecIdOf(providerSessionId) === undefined
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${providerSessionId} was not found.`,
        });
      }
      let answers = command.answers;
      if (runtimeRequest.kind === "user_input" && answers !== undefined) {
        const decoded = yield* decodeUserInputAnswers(answers).pipe(mapDispatchError(command));
        answers = Object.fromEntries(
          Object.entries(decoded).map(([questionId, answer]) => [
            questionId,
            typeof answer === "object" && "answers" in answer ? answer.answers : answer,
          ]),
        );
      }

      const approvalTurnItem = context.item;
      if (
        command.decision === "acceptAlways" &&
        approvalTurnItem?.type === "approval_request" &&
        approvalTurnItem.options?.some(
          (option) => option.decision === "acceptAlways" && option.scope === "project",
        ) &&
        !(yield* CanRememberProjectApproval)
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Changing project tool approvals requires permission to change settings.",
        });
      }
      // Adapters forward answer keys verbatim, so a key that names no question is lost silently.
      if (
        runtimeRequest.responseCapability.type === "live" &&
        approvalTurnItem?.type === "user_input_request" &&
        answers !== undefined
      ) {
        const questionIds = new Set(approvalTurnItem.questions.map((question) => question.id));
        const unknownKey = Object.keys(answers).find((key) => !questionIds.has(key));
        if (unknownKey !== undefined) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `No question has the id "${unknownKey}". Key each answer by a question id.`,
          });
        }
      }
      const resolvedNodeStatus =
        command.decision === "decline" || command.decision === "cancel"
          ? ("cancelled" as const)
          : ("completed" as const);
      let answerModel: ModelSelection | undefined;
      const replies: string[] = [];
      if (
        runtimeRequest.responseCapability.type === "message" &&
        resolvedNodeStatus !== "cancelled"
      ) {
        if (approvalTurnItem?.type !== "user_input_request") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The question for this request was not found.",
          });
        }
        const { thread, runs } = yield* projectionStore
          .getThreadRecords(command.threadId, ["runs"], {
            runStatuses: command.modelSelection
              ? ["preparing", "starting", "running", "waiting", "queued"]
              : [],
          })
          .pipe(mapDispatchError(command));
        yield* refuseMovedThread(command, thread.handoff);
        if (runs.length === 0) answerModel = command.modelSelection;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        if (
          !resolveProjectProviderInstanceEnabled(
            settings,
            thread.projectId,
            answerModel?.instanceId ?? thread.providerInstanceId,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The provider for this project is disabled.",
          });
        }
        const questionIds = new Set(approvalTurnItem.questions.map((question) => question.id));
        if (
          !Object.entries(answers ?? {}).every(
            ([questionId, answer]) =>
              questionIds.has(questionId) || isMessageQuestionAnswer(answer),
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Answer each question before sending.",
          });
        }
        for (const question of approvalTurnItem.questions) {
          const answer = answers?.[question.id];
          if (
            question.multiSelect === true &&
            question.required !== true &&
            Array.isArray(answer) &&
            answer.length === 0
          ) {
            replies.push(`${question.question}\n${USER_INPUT_NONE_SELECTED_ANSWER}`);
            continue;
          }
          const answered = isMessageQuestionAnswer(answer);
          // Clients send "" for a skipped optional question or an attachment-only answer.
          if (!answered && !command.attachmentsByQuestionId?.[question.id]?.length) {
            if (question.required === false) continue;
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Answer each question before sending.",
            });
          }
          if (!answered) {
            replies.push(question.question);
            continue;
          }
          replies.push(`${question.question}\n${formatQuestionReplyText(question, answer)}`);
        }
        if (replies.length === 0) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Enter an answer before sending.",
          });
        }
      }

      // An answer by message sends its files in question order; a live answer already names every file.
      const questionFiles = new Map(Object.entries(command.attachmentsByQuestionId ?? {}));
      const messageFiles =
        runtimeRequest.responseCapability.type === "message" &&
        approvalTurnItem?.type === "user_input_request"
          ? approvalTurnItem.questions.flatMap((question) => {
              const files = questionFiles.get(question.id);
              return files === undefined ? [] : [[question.id, files] as const];
            })
          : undefined;

      if (
        runtimeRequest.responseCapability.type === "live" &&
        approvalTurnItem?.type === "user_input_request" &&
        resolvedNodeStatus === "completed"
      ) {
        for (const question of approvalTurnItem.questions) {
          const answer = answers?.[question.id];
          if (!isMessageQuestionAnswer(answer)) continue;
          replies.push(`${question.question}\n${formatQuestionReplyText(question, answer)}`);
        }
      }

      const now = yield* DateTime.now;
      const resolvedRequest = {
        ...runtimeRequest,
        status: "resolved" as const,
        resolvedAt: now,
        ...(command.decision === undefined ? {} : { decision: command.decision }),
        ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
        ...(answers === undefined ? {} : { answers }),
      };
      const emitEvent = emit(events, command);
      const requestNode = context.node;
      // A live answer already reached the agent; clients fold its record into the question card.
      // Without a stamped responder the answer stays only on the question, not as anyone's message.
      const userReply =
        command.feedback !== undefined
          ? {
              messageId: MessageId.make(`approval-feedback:${command.requestId}`),
              text: command.feedback,
              createdBy: "user" as const,
              creationSource: "server" as const,
            }
          : runtimeRequest.responseCapability.type === "live" &&
              replies.length > 0 &&
              command.createdBy !== undefined
            ? {
                messageId: MessageId.make(`async-answer:${command.requestId}`),
                text: replies.join("\n\n"),
                createdBy: command.createdBy,
                creationSource: command.creationSource ?? "server",
              }
            : undefined;
      if (userReply !== undefined) {
        const { messageId } = userReply;
        // Record the reply for every client without dispatching a prompt to the parent agent.
        yield* emitEvent({
          type: "message.updated",
          threadId: command.threadId,
          ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
          nodeId: runtimeRequest.nodeId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId: command.threadId,
            runId: requestNode?.runId ?? null,
            nodeId: runtimeRequest.nodeId,
            role: "user",
            text: userReply.text,
            attachments: [],
            streaming: false,
            createdBy: userReply.createdBy,
            creationSource: userReply.creationSource,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
          nodeId: runtimeRequest.nodeId,
          occurredAt: now,
          payload: {
            id: idAllocator.derive.userTurnItem({ messageId }),
            threadId: command.threadId,
            runId: requestNode?.runId ?? null,
            nodeId: runtimeRequest.nodeId,
            providerThreadId:
              context.item?.providerThreadId ?? requestNode?.providerThreadId ?? null,
            providerTurnId: runtimeRequest.providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: yield* projectionStore
              .getNextTurnItemOrdinal(command.threadId)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
                ),
              ),
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId,
            inputIntent: "steer",
            text: userReply.text,
            attachments: [],
            createdBy: userReply.createdBy,
            creationSource: userReply.creationSource,
          },
        });
      }
      yield* emitEvent({
        type: "runtime-request.updated",
        threadId: command.threadId,
        ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
        nodeId: runtimeRequest.nodeId,
        ...(providerSession === undefined
          ? {}
          : {
              driver: providerSession.driver,
              providerInstanceId: providerSession.providerInstanceId,
            }),
        occurredAt: now,
        payload: resolvedRequest,
      });
      if (requestNode !== undefined) {
        yield* emitEvent({
          type: "node.updated",
          threadId: command.threadId,
          ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
          nodeId: requestNode.id,
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...requestNode,
            status: resolvedNodeStatus,
            completedAt: now,
          },
        });
      }

      if (approvalTurnItem !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          ...(approvalTurnItem.runId === null ? {} : { runId: approvalTurnItem.runId }),
          ...(approvalTurnItem.nodeId === null ? {} : { nodeId: approvalTurnItem.nodeId }),
          ...(providerSession === undefined
            ? {}
            : {
                driver: providerSession.driver,
                providerInstanceId: providerSession.providerInstanceId,
              }),
          occurredAt: now,
          payload: {
            ...approvalTurnItem,
            ...(approvalTurnItem.type === "user_input_request" &&
            (answers !== undefined || command.attachmentsByQuestionId !== undefined)
              ? {
                  questionAnswer: {
                    requestId: command.requestId,
                    answers: answers ?? {},
                    attachmentsByQuestionId:
                      messageFiles === undefined
                        ? (command.attachmentsByQuestionId ?? {})
                        : Object.fromEntries(messageFiles),
                    questionTextById: Object.fromEntries(
                      approvalTurnItem.questions.map((question) => [
                        question.id,
                        question.question,
                      ]),
                    ),
                  },
                }
              : {}),
            status: resolvedNodeStatus,
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      if (runtimeRequest.responseCapability.type === "message") {
        if (resolvedNodeStatus === "cancelled") return;
        let dispatchMode: Extract<
          OrchestrationV2Command,
          { type: "message.dispatch" }
        >["dispatchMode"] = {
          type: "queue_after_active",
        };
        const {
          run: activeRun,
          providerThread: activeProviderThread,
          providerTurn: activeProviderTurn,
        } = yield* projectionStore
          .getRunningTurnContext(command.threadId)
          .pipe(mapDispatchError(command));
        if (activeRun && activeProviderTurn && activeProviderThread?.providerSessionId) {
          const activeSession = yield* providerSessions
            .get(activeProviderThread.providerSessionId)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
          if (
            Option.isSome(activeSession) &&
            activeSession.value.providerSession.capabilities.turns.supportsActiveSteering
          ) {
            dispatchMode = { type: "steer_active", targetRunId: activeRun.id };
          }
        }
        const answer = {
          type: "message.dispatch" as const,
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: MessageId.make(`async-answer:${command.requestId}`),
          text: replies.join("\n\n"),
          attachments: (messageFiles ?? []).flatMap(([, files]) => files),
          createdBy: "user" as const,
          creationSource: "server" as const,
          ...(answerModel === undefined ? {} : { modelSelection: answerModel }),
          dispatchMode,
        };
        yield* dispatchMessage(answer, events, effects);
        return yield* recordSubagentFollowup(answer, events).pipe(mapDispatchError(answer));
      }
      if (providerSessionId === null) return;
      if (runtimeRequest.kind === "user_input" && resolvedNodeStatus === "completed") {
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(mapDispatchError(command));
        if (thread.snoozedUntil != null) {
          yield* emitEvent({
            type: "thread.unsnoozed",
            threadId: command.threadId,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            payload: { ...thread, snoozedUntil: null, snoozedAt: null, updatedAt: now },
          });
        }
      }
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:runtime-request.respond:${command.requestId}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "runtime-request.respond",
            providerSessionId,
            requestId: command.requestId,
            ...(command.decision === undefined ? {} : { decision: command.decision }),
            ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
            ...(answers === undefined ? {} : { answers }),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  /**
   * Respond resolves the request before delivery, and a failed delivery cannot
   * tell whether the provider is still waiting, so the answer stays recorded and
   * the timeline shows the failure instead of a run spinning with no question.
   */
  const dispatchRuntimeRequestDeliveryFail = Effect.fn(
    "Orchestrator.dispatchRuntimeRequestDeliveryFail",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "runtime-request.delivery.fail" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(mapDispatchError(command));
    if (thread.deletedAt !== null) return;
    const node = (yield* projectionStore
      .getRuntimeResponseContext(command.threadId, command.requestId)
      .pipe(mapDispatchError(command))).node;
    if (node === undefined) return;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(node.runId === null ? {} : { runId: node.runId }),
      nodeId: node.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`turn-item:runtime-request-delivery-failure:${command.requestId}`),
        threadId: command.threadId,
        runId: node.runId,
        nodeId: node.id,
        providerThreadId: node.providerThreadId,
        providerTurnId: node.providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread }),
        status: "failed",
        title: "Answer delivery not confirmed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure: {
          class: "transport_error",
          message: RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE,
          code: null,
          retryable: null,
        },
      },
    });
  });

  const dispatchThreadUserInputDismiss = Effect.fn("Orchestrator.dispatchThreadUserInputDismiss")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.user-input.dismiss" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const request = yield* projectionStore
        .getRuntimeRequest(command.threadId, command.requestId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (request === undefined || request.status !== "pending") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This question has already been answered.",
        });
      }
      if (request.kind !== "user_input" || request.responseCapability.type !== "message") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This question needs an answer. Answer it or stop the turn.",
        });
      }
      yield* dispatchRuntimeRequestRespond(
        {
          type: "runtime-request.respond",
          commandId: command.commandId,
          threadId: command.threadId,
          requestId: command.requestId,
          decision: "cancel",
        },
        events,
        effects,
      );
    },
  );

  const dispatchSteerSendNow = Effect.fn("Orchestrator.dispatchSteerSendNow")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "steer.send-now" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "providerThreads", "providerTurns", "turnItems"],
      { turnItemTypes: ["user_message"], turnItemStatuses: ["pending"] },
    );
    const item = projection.turnItems.find(
      (candidate) =>
        candidate.type === "user_message" &&
        candidate.messageId === command.messageId &&
        candidate.status === "pending" &&
        (candidate.inputIntent === "steer" || candidate.inputIntent === "promoted_queued_to_steer"),
    );
    const run = projection.runs.find((candidate) => candidate.id === item?.runId);
    const providerTurn = run === undefined ? undefined : providerTurnForRun(projection, run);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === providerTurn?.providerThreadId,
    );
    const providerSessionId = providerThread?.providerSessionId;
    if (item === undefined) {
      const read = yield* projectionStore
        .getTurnItem({
          threadId: command.threadId,
          itemId: idAllocator.derive.userTurnItem({ messageId: command.messageId }),
        })
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      // The agent can read the steer before the tap, or its resend, lands.
      if (
        read?.type === "user_message" &&
        read.status === "completed" &&
        (read.inputIntent === "steer" || read.inputIntent === "promoted_queued_to_steer")
      ) {
        return;
      }
    }
    // Once its turn ended unread, or a stop reached it, nothing is left to hurry.
    if (
      item?.type !== "user_message" ||
      run === undefined ||
      !isLiveRun(run) ||
      providerTurn?.status !== "running" ||
      providerThread === undefined ||
      providerSessionId == null ||
      (yield* stopReachedRun(command, command.threadId, run.id))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Message ${command.messageId} is not a steer waiting to be read.`,
      });
    }
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: run.id,
      ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...item, sentNow: true, updatedAt: now },
    });
    yield* Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${command.commandId}:provider-turn.steer-now:${providerTurn.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-turn.steer-now",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
          messageId: command.messageId,
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
  });

  const dispatchQueuedMessagePromoteToSteer = Effect.fn(
    "Orchestrator.dispatchQueuedMessagePromoteToSteer",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-message.promote-to-steer" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      [
        "runs",
        "nodes",
        "attempts",
        "messages",
        "providerThreads",
        "providerTurns",
        "providerSessions",
        "turnItems",
        "runtimeRequests",
        "subagents",
      ],
      // User messages measure a restart's model switch. Steering reads root and live nodes only.
      { turnItemTypes: ["user_message"], messageRoles: ["user"], omitSettledLeafNodes: true },
    );
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not active.`,
      });
    }
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.queuedRunId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${command.queuedRunId} is not queued.`,
      });
    }
    const queuedRootNode =
      queuedRun.rootNodeId === null
        ? undefined
        : projection.nodes.find((candidate) => candidate.id === queuedRun.rootNodeId);
    const queuedAttempt =
      queuedRun.activeAttemptId === null
        ? undefined
        : projection.attempts.find((candidate) => candidate.id === queuedRun.activeAttemptId);
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    if (
      queuedRootNode === undefined ||
      queuedAttempt === undefined ||
      queuedMessage === undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${queuedRun.id} is missing message or execution state.`,
      });
    }
    if (
      queuedMessage.delegatedCompletion !== undefined ||
      queuedMessage.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be promoted to Steer.",
      });
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    // A scheduled delivery steers on the thread's current pick, so /goal must suit that provider.
    const modelSelection = queuedRunModelSelection(projection, queuedRun);
    const parsedGoalCommand = parseGoalCommand(queuedMessage);
    const goalCommand =
      parsedGoalCommand === null ||
      (yield* goalDriverFor(command, modelSelection.instanceId)) === undefined
        ? null
        : parsedGoalCommand;
    const target = projection.runs.find((run) => run.id === command.targetRunId);
    const targetMessage = projection.messages.find(
      (message) => message.id === target?.userMessageId,
    );
    const unattendedRefusal = new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "The current turn can't take this message as is, so it stays queued.",
    });
    // Unlike Send now, a scheduled task's promotion never skips, stops, reorders or restarts.
    if (
      command.unattended === true &&
      (parsedGoalCommand !== null ||
        isSlashCommand(queuedMessage) ||
        !unattendedSteerAllowed(
          projection,
          command.targetRunId,
          modelSelection,
          queuedMessage.attachments.length > 0,
        ))
    ) {
      return yield* unattendedRefusal;
    }
    // A compacting turn cannot take steering input, so steering skips the compaction instead.
    if (
      target !== undefined &&
      targetMessage !== undefined &&
      isCompactionCommandMessage(targetMessage)
    ) {
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      const stops =
        isLiveRun(target) && !(yield* stopReachedRun(command, command.threadId, target.id));
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Skipped compaction to send a queued message",
        now,
      });
    }
    // Skipping compaction starts the message as its own turn; steering would join the current one.
    if (queuedRun.freshContext === true) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A message that starts a fresh session can't steer the current turn.",
      });
    }
    // Steering joins a turn that was not asked for this message's result, so it would be lost.
    if (queuedRun.outputSchema !== undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A message that asks for a result can't steer the current turn.",
      });
    }
    // A steered command replaces the turn's task, so promoting one only moves it first.
    const isCommand = goalCommand !== null || isSlashCommand(queuedMessage);
    // The agent would decline this steer and queue it again, so it runs next like a command.
    const needsOwnTurn =
      !isCommand && target !== undefined && isLiveRun(target)
        ? yield* providerAdapters.get(target.providerInstanceId).pipe(
            Effect.flatMap(
              (adapter) =>
                (target.providerThreadId === null
                  ? undefined
                  : adapter.needsOwnTurn?.({
                      text: queuedMessage.text,
                      providerThreadId: target.providerThreadId,
                    })) ?? Effect.succeed(false),
            ),
            Effect.orElseSucceed(() => false),
          )
        : false;
    if (isCommand || needsOwnTurn) {
      if (command.unattended === true) return yield* unattendedRefusal;
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      const goal = projection.providerThreads.find(
        (candidate) => candidate.id === target?.providerThreadId,
      )?.goal;
      const stops =
        goalCommand !== null &&
        target !== undefined &&
        isLiveRun(target) &&
        goalCommandStopsActiveRun(goalCommand, goal?.status ?? null) &&
        (targetMessage === undefined || !isNativeMaintenanceCommand(targetMessage)) &&
        !(yield* stopReachedRun(command, command.threadId, target.id));
      const alreadyFirst =
        queuedRunsInDeliveryOrder(projection).find(
          (run) => !isAutomaticCompletionRun(projection, run),
        )?.id === queuedRun.id;
      if (!stops && alreadyFirst) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: isCommand
            ? "Commands can't be sent into a running turn; it will run next."
            : "Skills can't join a running turn; this message will run when the turn ends.",
        });
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Stopped to apply /goal",
        now,
      });
    }
    if (
      (target?.status === "preparing" ||
        target?.status === "starting" ||
        (target?.status === "running" &&
          (!projection.providerTurns.some(
            (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
          ) ||
            // "Steer now" goes in as a typed steer would; only the automatic release waits
            // for the compaction to succeed.
            (yield* compactionHoldsSteer(
              projection,
              target,
              queuedRun.steerWhenReadyRunId === target.id &&
                isDeferredSteerPromotion(command.commandId),
            ).pipe(mapDispatchError(command)))))) &&
      !(yield* stopReachedRun(command, command.threadId, target.id))
    ) {
      if (yield* limitForbidsParkedSteer) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "The current turn is not running yet. Try again once it is.",
        });
      }
      yield* ensureSteeringMessage(command, queuedMessage);
      const adapter = yield* providerAdapters
        .get(target.providerInstanceId)
        .pipe(mapDispatchError(command));
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      yield* commandPolicy
        .decideSteeringExecution({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: target.providerInstanceId,
          capabilities,
        })
        .pipe(mapDispatchError(command));
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, steerWhenReadyRunId: target.id },
      });
      return;
    }
    // A parked steer the turn refuses for any reason waits as its own run instead of failing
    // every signal. Its promotion writes to scratch refs so a refusal leaves nothing behind.
    const releasesOnRefusal =
      queuedRun.steerWhenReadyRunId === command.targetRunId &&
      isDeferredSteerPromotion(command.commandId);
    const promotedEvents = releasesOnRefusal ? yield* Ref.make(yield* Ref.get(events)) : events;
    const promotedEffects = releasesOnRefusal ? yield* Ref.make(yield* Ref.get(effects)) : effects;
    const emitPromoted = emit(promotedEvents, command);
    yield* emitPromoted({
      type: "run.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedRun,
        status: "cancelled",
        queuePosition: null,
        completedAt: now,
      },
    });
    yield* emitPromoted({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedAttempt,
        status: "cancelled",
        completedAt: now,
      },
    });
    yield* emitPromoted({
      type: "node.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      nodeId: queuedRootNode.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...queuedRootNode,
        status: "cancelled",
        completedAt: now,
      },
    });

    const refusal = yield* dispatchSteerIntoRun({
      command,
      events: promotedEvents,
      effects: promotedEffects,
      projection,
      modelSelection,
      targetRunId: command.targetRunId,
      messageId: queuedMessage.id,
      text: queuedMessage.text,
      attachments: queuedMessage.attachments,
      ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
      createdBy: queuedMessage.createdBy,
      creationSource: queuedMessage.creationSource,
      ...(queuedMessage.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: queuedMessage.scheduledTaskId }),
      ...(queuedMessage.senderThreadId === undefined
        ? {}
        : { senderThreadId: queuedMessage.senderThreadId }),
      ...(queuedMessage.linkedSender === undefined
        ? {}
        : { linkedSender: queuedMessage.linkedSender }),
      ...(queuedMessage.idleCompaction === undefined
        ? {}
        : { idleCompaction: queuedMessage.idleCompaction }),
      ...(queuedMessage.followsThreadSelection === true
        ? { followsThreadSelection: true as const }
        : {}),
      forceRestart: false,
    }).pipe(
      Effect.as(undefined),
      Effect.catch((cause) => (releasesOnRefusal ? Effect.succeed(cause) : Effect.fail(cause))),
    );
    if (refusal === undefined) {
      if (releasesOnRefusal) {
        yield* Ref.set(events, yield* Ref.get(promotedEvents));
        yield* Ref.set(effects, yield* Ref.get(promotedEffects));
      }
      return;
    }
    yield* Effect.logInfo("Queued a deferred steer its turn refused", {
      threadId: command.threadId,
      runId: queuedRun.id,
      cause: refusal,
    });
    const { steerWhenReadyRunId: _target, ...queued } = queuedRun;
    yield* releaseHeldSteer(command, events, queued, queuedMessage);
  });

  // Writes the run without its mark and gives it the follow-up task a queued message would have.
  const releaseHeldSteer = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      {
        readonly type:
          | "queued-run.steer-target-ended"
          | "queued-run.start"
          | "queued-run.edit"
          | "queued-message.promote-to-steer";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    run: OrchestrationV2Run,
    message: OrchestrationV2ThreadProjection["messages"][number] | undefined,
  ) {
    yield* emit(
      events,
      command,
    )({
      type: "run.updated",
      threadId: command.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: yield* DateTime.now,
      payload: run,
    });
    // A run that already started keeps the snapshot it started with; a task bound now would be lost.
    if (message === undefined || run.status !== "queued") return;
    yield* recordSubagentFollowup(
      {
        type: "message.dispatch",
        commandId: command.commandId,
        threadId: command.threadId,
        messageId: message.id,
        text: message.text,
        attachments: message.attachments,
        dispatchMode: { type: "queue_after_active" },
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        ...(message.notification === undefined ? {} : { notification: message.notification }),
        ...(message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
        ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
      },
      events,
      { message, run },
    ).pipe(mapDispatchError(command));
  });

  const dispatchQueuedRunSteerTargetEnded = Effect.fn(
    "Orchestrator.dispatchQueuedRunSteerTargetEnded",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "queued-run.steer-target-ended" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const reject = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      });
    const held = (yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
      .pipe(mapDispatchError(command))).runs[0];
    if (
      held?.steerWhenReadyRunId === undefined ||
      delegatedTaskTerminalStatus(held.status) !== null
    ) {
      return yield* reject(`Run ${command.runId} is not a held steer.`);
    }
    const { runs, messages } = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "messages"], {
        runIds: [held.steerWhenReadyRunId],
        messageIds: [held.userMessageId],
      })
      .pipe(mapDispatchError(command));
    if (runs.some(isLiveRun)) {
      return yield* reject(`Run ${held.steerWhenReadyRunId} can still take the steer.`);
    }
    const { steerWhenReadyRunId: _target, ...run } = held;
    yield* releaseHeldSteer(command, events, run, messages[0]);
  });

  const dispatchQueuedRunReorder = Effect.fn("Orchestrator.dispatchQueuedRunReorder")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.reorder" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["runs", "messages"], {
      messageRoles: ["user"],
    });
    const queuedRuns = queuedRunsInDeliveryOrder(projection);
    const moving = queuedRuns.find((run) => run.id === command.runId);
    if (moving === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const movingMessage = projection.messages.find(
      (candidate) => candidate.id === moving.userMessageId,
    );
    if (
      movingMessage?.delegatedCompletion !== undefined ||
      movingMessage?.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be reordered.",
      });
    }
    const automaticRuns = queuedRuns.filter((run) => isAutomaticCompletionRun(projection, run));
    if (
      command.beforeRunId !== null &&
      automaticRuns.some((run) => run.id === command.beforeRunId)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Queued messages cannot be reordered ahead of automatic completion delivery.",
      });
    }
    const reorderableRuns = queuedRuns.filter((run) => !isAutomaticCompletionRun(projection, run));
    const withoutMoving = reorderableRuns.filter((run) => run.id !== command.runId);
    // A target that left the queue by starting, as the head does, is ahead of every queued run
    // even once it ends, so going before it is going first. One cancelled unstarted refuses.
    const targetLeftQueue =
      command.beforeRunId !== null &&
      !queuedRuns.some((run) => run.id === command.beforeRunId) &&
      projection.runs.some((run) => run.id === command.beforeRunId && run.startedAt !== null);
    const beforeIndex =
      command.beforeRunId === null
        ? withoutMoving.length
        : targetLeftQueue
          ? 0
          : withoutMoving.findIndex((run) => run.id === command.beforeRunId);
    if (beforeIndex === -1) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queue target ${command.beforeRunId} is not queued.`,
      });
    }
    const reordered = [
      ...automaticRuns,
      ...withoutMoving.slice(0, beforeIndex),
      moving,
      ...withoutMoving.slice(beforeIndex),
    ];
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* Effect.forEach(
      reordered,
      (run, index) =>
        Effect.gen(function* () {
          const queuePosition = index + 1;
          if (run.queuePosition === queuePosition) {
            return;
          }
          yield* emitEvent({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...run,
              queuePosition,
            },
          });
        }),
      { concurrency: 1 },
    );
  });

  const dispatchQueuedRunCancel = Effect.fn("Orchestrator.dispatchQueuedRunCancel")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.cancel" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    // Settling disposes a cancelled wake's whole cohort, so a sibling's late result cannot unsettle it.
    disposes: "wake" | "cohort" = "wake",
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "messages", "nodes", "attempts", "subagents", "turnItems"],
      // Cancelling reads the queued run's own message and root node, never a settled leaf.
      {
        turnItemTypes: [],
        messageRoles: ["user"],
        messageRunIds: [command.runId],
        omitSettledLeafNodes: true,
      },
    );
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.runId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    const now = yield* DateTime.now;
    if (queuedMessage?.delegatedCompletion !== undefined) {
      yield* disposeDelegatedCompletionCohort({
        command,
        events,
        projection,
        parentRunId: queuedMessage.delegatedCompletion.parentRunId,
        disposition: "disposed",
        now,
        cancelQueuedDelivery: false,
        ...(disposes === "wake"
          ? { interruptedWakeTaskIds: queuedMessage.delegatedCompletion.taskIds }
          : {}),
      });
    }
    yield* emitQueuedRunCancellation({ command, events, projection, run: queuedRun, now });
  });

  const dispatchRunOutputSubmit = Effect.fn("Orchestrator.dispatchRunOutputSubmit")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "run.output.submit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
      .pipe(mapDispatchError(command));
    if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          projection.thread.deletedAt !== null
            ? `Thread ${command.threadId} is deleted.`
            : `Thread ${command.threadId} is archived.`,
      });
    }
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    if (run?.outputSchema === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was not asked for a result.`,
      });
    }
    // The service picks the active run, but the run can end before this command is its turn. A
    // completed turn takes its result, or a correction, from a turn woken for it.
    if (!isActiveRun(run) && run.status !== "completed") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is ${run.status} and takes no result.`,
      });
    }
    // A stopped run stays active until its provider settles; what it submits then is not kept.
    if (yield* stopReachedRun(command, command.threadId, run.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was stopped and takes no result.`,
      });
    }
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "run.output-submitted",
      threadId: command.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        runId: run.id,
        output: { value: command.value, submittedAt: DateTime.formatIso(now) },
      },
    });
  });

  const dispatchQueuedRunEdit = Effect.fn("Orchestrator.dispatchQueuedRunEdit")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    if (command.text.trim().length === 0) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${command.runId} cannot be edited to an empty message.`,
      });
    }
    const projection = yield* loadProjectionForCommand(command, ["runs", "messages", "turnItems"], {
      turnItemTypes: ["user_message"],
      messageRoles: ["user"],
    });
    const queuedRun = projection.runs.find((candidate) => candidate.id === command.runId);
    if (queuedRun === undefined || queuedRun.status !== "queued") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const queuedMessage = projection.messages.find(
      (candidate) => candidate.id === queuedRun.userMessageId,
    );
    if (queuedMessage === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${queuedRun.id} has no user message.`,
      });
    }
    if (
      queuedMessage.delegatedCompletion !== undefined ||
      queuedMessage.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be edited.",
      });
    }
    const modelSelection = command.modelSelection ?? queuedRunModelSelection(projection, queuedRun);
    yield* ensureGoalCommandSupported(
      command,
      { text: command.text, attachments: command.attachments ?? queuedMessage.attachments },
      modelSelection.instanceId,
    );
    // Older clients strip fullSizeBytes on decode; retain authoritative server attachment metadata.
    const existingAttachmentsById = new Map(
      queuedMessage.attachments.map((attachment) => [attachment.id, attachment]),
    );
    const resolvedAttachments =
      command.attachments === undefined
        ? undefined
        : command.attachments.map((attachment) => {
            const existing = existingAttachmentsById.get(attachment.id);
            return existing !== undefined && existing.type === attachment.type
              ? existing
              : attachment;
          });
    const editProblem =
      queuedRun.outputSchema === undefined
        ? null
        : outputRequestProblem(queuedRun.outputSchema, {
            text: command.text,
            attachments: resolvedAttachments ?? queuedMessage.attachments,
          });
    if (editProblem !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: editProblem,
      });
    }
    const queuedTurnItem = projection.turnItems.find(
      (candidate) => candidate.type === "user_message" && candidate.messageId === queuedMessage.id,
    );

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const editedRun =
      command.modelSelection === undefined
        ? queuedRun
        : { ...queuedRun, modelSelection, providerInstanceId: modelSelection.instanceId };
    // A command cannot steer, so an edit into one keeps it queued where it is.
    const releasesSteer =
      queuedRun.steerWhenReadyRunId !== undefined &&
      (isSlashCommand({
        text: command.text,
        attachments: resolvedAttachments ?? queuedMessage.attachments,
      }) ||
        (yield* limitForbidsParkedSteer));
    if (editedRun !== queuedRun && !releasesSteer) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: editedRun.providerInstanceId,
        occurredAt: now,
        payload: editedRun,
      });
    }
    const editedAttachments =
      resolvedAttachments === undefined ? {} : { attachments: resolvedAttachments };
    const { followsThreadSelection: _followsThreadSelection, ...pinnedMessage } = queuedMessage;
    const editedMessage = command.modelSelection === undefined ? queuedMessage : pinnedMessage;
    yield* emitEvent({
      type: "message.updated",
      threadId: command.threadId,
      runId: queuedRun.id,
      ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
      providerInstanceId: editedRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...editedMessage,
        text: command.text,
        ...editedAttachments,
        ...(command.context ? { context: command.context } : {}),
        updatedAt: now,
      },
    });
    if (queuedTurnItem !== undefined && queuedTurnItem.type === "user_message") {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        ...(queuedRun.rootNodeId === null ? {} : { nodeId: queuedRun.rootNodeId }),
        providerInstanceId: editedRun.providerInstanceId,
        occurredAt: now,
        payload: {
          ...queuedTurnItem,
          text: command.text,
          ...editedAttachments,
          ...(command.context ? { context: command.context } : {}),
          updatedAt: now,
        },
      });
    }
    if (releasesSteer) {
      const { steerWhenReadyRunId: _, ...queued } = editedRun;
      yield* releaseHeldSteer(command, events, queued, {
        ...editedMessage,
        text: command.text,
        ...editedAttachments,
        ...(command.context ? { context: command.context } : {}),
      });
    }
    // Thread deletion only cleans files the thread still references.
    const keptAttachmentIds = new Set(
      (command.attachments ?? queuedMessage.attachments).map((attachment) => attachment.id),
    );
    const droppedAttachmentIds = queuedMessage.attachments
      .map((attachment) => attachment.id)
      .filter((id) => !keptAttachmentIds.has(id));
    if (droppedAttachmentIds.length > 0) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:attachment.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "attachment.cleanup",
            attachmentIds: droppedAttachmentIds,
            skipReferenced: true,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  const subagentCount = (threadId: ThreadId) =>
    projectionStore
      .getSubagentCount(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const loadProjectionForCommand = <K extends ProjectionRecordField>(
    command: OrchestrationV2ServerCommand,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    projectionStore
      .getThreadRecords(commandThreadId(command), fields, filter)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: commandThreadId(command), cause }),
        ),
      );

  const snoozeBlocker = Effect.fn("orchestrationV2.snoozeBlocker")(function* (
    command: OrchestrationV2ServerCommand,
    projection: Pick<OrchestrationV2ThreadProjection, "runs" | "runtimeRequests">,
  ) {
    if (
      projection.runtimeRequests.some(
        (request) => request.status === "pending" && request.kind !== "user_input",
      )
    ) {
      return "has a pending approval";
    }
    const queuedRuns = projection.runs.filter((run) => run.status === "queued");
    const queuedMessages =
      queuedRuns.length === 0
        ? []
        : (yield* loadProjectionForCommand(command, ["messages"], {
            messageIds: queuedRuns.map((run) => run.userMessageId),
          })).messages;
    const automaticMessageIds = new Set(
      queuedMessages
        .filter(
          (message) =>
            message.notification !== undefined ||
            message.delegatedCompletion !== undefined ||
            message.scheduledTaskId !== undefined,
        )
        .map((message) => message.id),
    );
    const userRuns = queuedRuns.filter((run) => !automaticMessageIds.has(run.userMessageId));
    // User work waiting behind a usage limit cannot start until the reset or the user acts.
    const latest = latestExecutedRun(projection.runs);
    const limitRecords =
      userRuns.length === 0 || latest?.status !== "failed"
        ? null
        : yield* loadProjectionForCommand(command, ["turnItems", "providerSessions"], {
            turnItemTypes: ["error"],
            turnItemRunIds: [latest.id],
          });
    const heldBehindLimit =
      limitRecords !== null &&
      userRuns.every((run) =>
        usageLimitHoldsQueue({ ...limitRecords, runs: projection.runs }, run.providerInstanceId),
      );
    if (userRuns.length > 0 && !heldBehindLimit) {
      return "has a queued run";
    }
    return null;
  });

  const preparedRunState = (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "prepared-run.release"
          | "prepared-run.progress"
          | "prepared-run.fail"
          | "prepared-run.retry";
      }
    >,
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "attempts" | "nodes" | "providerThreads" | "turnItems"
    >,
  ) => {
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const attempt = projection.attempts.find((candidate) => candidate.id === run?.activeAttemptId);
    const rootNode = projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === run?.providerThreadId,
    );
    const preparationItem = projection.turnItems.find(
      (
        candidate,
      ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> =>
        candidate.runId === command.runId &&
        candidate.type === "command_execution" &&
        candidate.input === WORKSPACE_PREPARATION_INPUT,
    );
    if (
      run === undefined ||
      (command.type === "prepared-run.retry"
        ? run.status !== "failed" && run.status !== "interrupted"
        : run.status !== "preparing") ||
      attempt === undefined ||
      rootNode === undefined ||
      providerThread === undefined ||
      preparationItem === undefined
    ) {
      return null;
    }
    return { run, attempt, rootNode, providerThread, preparationItem } as const;
  };

  const dispatchPreparedRunProgress = Effect.fn("Orchestrator.dispatchPreparedRunProgress")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.progress" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        { turnItemTypes: ["command_execution"], turnItemRunId: command.runId },
      );
      const state = preparedRunState(command, projection);
      if (state === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not awaiting workspace preparation.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...state.preparationItem,
          title: command.phase === "worktree" ? "Preparing worktree" : "Starting setup script",
          updatedAt: now,
        },
      });
    },
  );

  const dispatchPreparedRunRelease = Effect.fn("Orchestrator.dispatchPreparedRunRelease")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.release" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
        { turnItemTypes: ["command_execution"], turnItemRunId: command.runId },
      );
      const state = preparedRunState(command, projection);
      if (state === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} is not awaiting workspace preparation.`,
        });
      }
      const now = yield* DateTime.now;
      const checkpointCwd = yield* resolveCheckpointCwd(
        projection.thread,
        state.run.modelSelection,
      ).pipe(mapDispatchError(command));
      const checkpointScope = yield* checkpointService
        .prepareRootRunScope({
          threadId: command.threadId,
          runId: state.run.id,
          rootNodeId: state.rootNode.id,
          providerThreadId: state.providerThread.id,
          cwd: checkpointCwd ?? projection.thread.worktreePath ?? process.cwd(),
          createdAt: now,
        })
        .pipe(mapDispatchError(command));
      const emitEvent = emit(events, command);
      yield* emitEvent({
        type: "checkpoint-scope.created",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: checkpointScope,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.rootNode, checkpointScopeId: checkpointScope.id },
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...state.preparationItem,
          status: "completed",
          title: "Workspace ready",
          output: "Workspace preparation completed.",
          exitCode: 0,
          completedAt: now,
          updatedAt: now,
        },
      });
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerInstanceId: state.run.providerInstanceId,
        occurredAt: now,
        payload: { ...state.run, status: "starting" },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-turn.start:${state.run.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: { type: "provider-turn.start", runId: state.run.id },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  const dispatchPreparedRunFail = Effect.fn("Orchestrator.dispatchPreparedRunFail")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.fail" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
      { turnItemTypes: ["command_execution"], turnItemRunId: command.runId },
    );
    const state = preparedRunState(command, projection);
    if (state === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not awaiting workspace preparation.`,
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: { ...state.attempt, status: "failed", completedAt: now },
    });
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: { ...state.rootNode, status: "failed", completedAt: now },
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: {
        ...state.preparationItem,
        status: "failed",
        title: "Workspace preparation failed",
        output: command.failure.message,
        exitCode: 1,
        completedAt: now,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: {
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: state.providerThread.driver,
          nativeItemId: `workspace-preparation-failure:${state.run.id}`,
        }),
        threadId: command.threadId,
        runId: state.run.id,
        nodeId: state.rootNode.id,
        providerThreadId: state.providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(projection),
        status: "failed",
        title: "Workspace preparation failed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure: {
          ...command.failure,
          code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
        },
      },
    });
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
      payload: { ...state.run, status: "failed", completedAt: now },
    });
  });

  const dispatchPreparedRunRetry = Effect.fn("Orchestrator.dispatchPreparedRunRetry")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "prepared-run.retry" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const retryStopped = yield* WorktreeSetupTracker.WorkspaceRetryStopped;
    if (yield* retryStopped) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Workspace preparation retry was stopped.",
      });
    }
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
      {
        turnItemTypes: [
          "command_execution",
          "error",
          "run_interrupt_request",
          "run_interrupt_result",
        ],
        turnItemRunId: command.runId,
      },
    );
    const handoff = projection.thread.handoff;
    if (handoff?.state === "departing" || handoff?.state === "departed") {
      return yield* new OrchestratorThreadMovedError({
        commandId: command.commandId,
        threadId: command.threadId,
        label: handoff.label,
        state: handoff.state,
      });
    }
    const state = preparedRunState(command, projection);
    const failureItem = projection.turnItems.find(
      (candidate): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "error" }> =>
        candidate.type === "error" &&
        candidate.status === "failed" &&
        candidate.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
    );
    if (
      state === null ||
      state.run.workspacePreparation === undefined ||
      (state.run.status === "interrupted"
        ? state.run.workspacePreparation.type !== "worktree" ||
          state.run.startedAt !== null ||
          state.preparationItem.status !== "interrupted"
        : failureItem === undefined) ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} has no workspace preparation to retry.`,
      });
    }
    if (projection.runs.some((run) => run.id !== state.run.id && isActiveRun(run))) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Another run is active on this thread.",
      });
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const scope = {
      threadId: command.threadId,
      runId: state.run.id,
      nodeId: state.rootNode.id,
      providerInstanceId: state.run.providerInstanceId,
      occurredAt: now,
    };
    // Retry reuses the run, so an earlier Stop must stop applying to it.
    for (const item of projection.turnItems) {
      if (
        item !== failureItem &&
        (state.run.status !== "interrupted" ||
          (item.type !== "run_interrupt_request" && item.type !== "run_interrupt_result"))
      )
        continue;
      yield* emitEvent({
        ...scope,
        type: "turn-item.updated",
        payload: { ...item, status: "cancelled", updatedAt: now },
      });
    }
    yield* emitEvent({
      ...scope,
      type: "turn-item.updated",
      payload: {
        ...withoutPreparationResult(state.preparationItem),
        status: "running",
        title: WORKSPACE_PREPARATION_INPUT,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* emitEvent({
      ...scope,
      type: "run-attempt.updated",
      payload: { ...state.attempt, status: "pending", completedAt: null },
    });
    yield* emitEvent({
      ...scope,
      type: "node.updated",
      payload: { ...state.rootNode, status: "pending", completedAt: null },
    });
    yield* emitEvent({
      ...scope,
      type: "run.updated",
      payload: { ...state.run, status: "preparing", completedAt: null },
    });
    // Messages held by this preparation follow the run again. A later run's hold stays in place.
    const preparationOwnsQueue = latestExecutedRun(projection.runs)?.id === state.run.id;
    for (const run of projection.runs) {
      if (!preparationOwnsQueue || run.status !== "queued" || run.queueHeld !== true) continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      });
    }
  });

  // Ends each native subagent's record, its own thread's runless root turns, and the
  // subagents it started there, which a provider can record on that thread rather than its parent's.
  const endNativeSubagentTrees = Effect.fn("Orchestrator.endNativeSubagentTrees")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.background-work.settle" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly dying: ReadonlyArray<DyingNativeSubagent>;
      readonly childThreadIds: Set<ThreadId>;
      readonly now: DateTime.Utc;
      readonly cleanup?: true;
    }) {
      const allocateEventId = () =>
        idAllocator.allocate.event({
          threadId: input.command.threadId,
          commandId: input.command.commandId,
        });
      const cleanup = input.cleanup === undefined ? {} : { cleanup: input.cleanup };
      const dying = [...input.dying];
      const { childThreadIds } = input;
      for (const { projection, subagent } of dying) {
        const ended = yield* endOrphanedNativeSubagent({
          projection,
          subagentId: subagent.subagentId,
          status: "interrupted",
          now: input.now,
          ...cleanup,
          emitted: yield* Ref.get(input.events),
          allocateEventId,
        }).pipe(mapDispatchError(input.command));
        yield* Ref.update(input.events, (events) => [...events, ...ended]);
        const childThreadId = subagent.childThreadId;
        if (
          subagent.origin !== "provider_native" ||
          childThreadId === null ||
          childThreadIds.has(childThreadId)
        ) {
          continue;
        }
        childThreadIds.add(childThreadId);
        const child = yield* projectionStore
          .getThreadRecords(childThreadId, ["nodes", "providerTurns", "subagents", "turnItems"], {
            // Runless items are the subagent's; any run there is the user's own.
            turnItemRunIds: [null],
            turnItemStatuses: ["pending", "running", "waiting"],
          })
          .pipe(
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
            mapDispatchError(input.command),
          );
        if (child === null) continue;
        const childEnded = yield* endRunlessRootTurns({
          threadId: childThreadId,
          providerInstanceId: subagent.providerInstanceId,
          projection: child,
          status: "interrupted",
          now: input.now,
          ...cleanup,
          emitted: yield* Ref.get(input.events),
          allocateEventId,
        }).pipe(mapDispatchError(input.command));
        yield* Ref.update(input.events, (events) => [...events, ...childEnded]);
        for (const nested of child.turnItems) {
          if (nested.type === "subagent") dying.push({ projection: child, subagent: nested });
        }
        for (const nested of child.subagents) {
          if (nested.origin === "provider_native" && nested.runId === null) {
            dying.push({ projection: child, subagent: nativeSubagentRef(nested) });
          }
        }
      }
    },
  );

  const settleBackgroundWork = Effect.fn("Orchestrator.settleBackgroundWork")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "nodes" | "subagents" | "turnItems" | "providerThreads"
    >;
    readonly stoppedProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
    readonly stoppedRun: OrchestrationV2Run;
    readonly now: DateTime.Utc;
  }) {
    const emitEvent = emit(input.events, input.command);
    const runsById = new Map(input.projection.runs.map((run) => [run.id, run]));
    const childThreadIds = new Set<ThreadId>();
    const liveness = new Map<string, boolean>();
    const hasLiveSession = Effect.fn("Orchestrator.hasLiveSession")(function* (
      providerThreadId: OrchestrationV2ProviderThread["id"],
    ) {
      const known = liveness.get(providerThreadId);
      if (known !== undefined) return known;
      const sessionId = input.projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      )?.providerSessionId;
      const live =
        sessionId !== null &&
        sessionId !== undefined &&
        Option.isSome(
          yield* providerSessions.get(sessionId).pipe(Effect.orElseSucceed(() => Option.none())),
        );
      liveness.set(providerThreadId, live);
      return live;
    });
    const stillReportsBackgroundWork = Effect.fnUntraced(function* (
      providerThread: OrchestrationV2ProviderThread,
    ) {
      if (providerThread.providerSessionId == null) return false;
      const session = yield* providerSessions
        .get(providerThread.providerSessionId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(session) || session.value.hasPendingBackgroundWorkForThread === undefined) {
        return false;
      }
      return yield* (
        session.value
          .hasPendingBackgroundWorkForThread(providerThread)
          // A failed probe cannot confirm that the work ended.
          .pipe(Effect.catchCause(() => Effect.succeed(true)))
      );
    });
    for (const item of pendingBackgroundTurnItems({
      turnItems: input.projection.turnItems,
      runs: input.projection.runs,
    })) {
      // A background script is Onicode's: only thread Stop or its own Stop control ends it.
      if (codeExecIdOfTurnItem(item) !== undefined) continue;
      const run = item.runId === null ? undefined : runsById.get(item.runId);
      if (run !== undefined && runRanAfter(run, input.stoppedRun)) continue;
      const providerThreadId = item.providerThreadId ?? null;
      if (
        providerThreadId !== null &&
        providerThreadId !== input.stoppedProviderThreadId &&
        (yield* hasLiveSession(providerThreadId))
      ) {
        continue;
      }
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: input.command.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        ...(run === undefined ? {} : { providerInstanceId: run.providerInstanceId }),
        occurredAt: input.now,
        payload: {
          ...item,
          status: "interrupted",
          completedAt: input.now,
          updatedAt: input.now,
        },
      });
      // Its tool call node too, unless this command already ended it.
      const node =
        item.nodeId === null
          ? undefined
          : input.projection.nodes.find((candidate) => candidate.id === item.nodeId);
      if (
        node !== undefined &&
        node.kind === "tool_call" &&
        isOrchestrationV2WorkActive(node.status) &&
        !(yield* Ref.get(input.events)).some(
          (event) => event.type === "node.updated" && event.nodeId === node.id,
        )
      ) {
        yield* emitEvent({
          type: "node.updated",
          threadId: input.command.threadId,
          ...(node.runId === null ? {} : { runId: node.runId }),
          nodeId: node.id,
          ...(run === undefined ? {} : { providerInstanceId: run.providerInstanceId }),
          occurredAt: input.now,
          payload: { ...node, status: "interrupted", completedAt: input.now },
        });
      }
      if (item.type !== "subagent") continue;
      // A native subagent died with the process too.
      yield* endNativeSubagentTrees({
        command: input.command,
        events: input.events,
        dying: [{ projection: input.projection, subagent: item }],
        childThreadIds,
        now: input.now,
      });
    }
    for (const providerThread of input.projection.providerThreads) {
      if ((providerThread.pendingBackgroundTasks?.length ?? 0) === 0) continue;
      if (providerThread.id === input.stoppedProviderThreadId) {
        // A refused newer start can take ownership and reject the stopped
        // turn's roster clear. Reconcile it without hiding surviving work.
        if (yield* stillReportsBackgroundWork(providerThread)) continue;
      } else if (yield* hasLiveSession(providerThread.id)) {
        continue;
      }
      const lastRun = input.projection.runs.find(
        (run) => run.ordinal === providerThread.lastRunOrdinal,
      );
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: input.command.threadId,
        driver: providerThread.driver,
        providerInstanceId: providerThread.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...providerThread,
          status:
            providerThread.status === "active" &&
            lastRun !== undefined &&
            !runRanAfter(lastRun, input.stoppedRun)
              ? "idle"
              : providerThread.status,
          pendingBackgroundTasks: [],
          updatedAt: input.now,
        },
      });
    }
  });

  const runInterruptReason = Effect.fnUntraced(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    runId: RunId,
  ) {
    const isRequest = (
      item: OrchestrationV2TurnItem,
    ): item is Extract<OrchestrationV2TurnItem, { readonly type: "run_interrupt_request" }> =>
      item.runId === runId && item.type === "run_interrupt_request";
    const pending = (yield* Ref.get(events))
      .flatMap((event) => (event.type === "turn-item.updated" ? [event.payload] : []))
      .findLast(isRequest);
    if (pending !== undefined) return pending.message;
    const { turnItems } = yield* projectionStore
      .getThreadRecords(command.threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemStatuses: ["completed"],
        turnItemRunIds: [runId],
      })
      .pipe(mapDispatchError(command));
    return turnItems.find(isRequest)?.message;
  });

  // A successful Stop may have no terminal event to ingest: the session or
  // native turn already died, or its final write failed when storage filled.
  const settleInterruptedRun = Effect.fn("Orchestrator.settleInterruptedRun")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.background-work.settle" }
    >;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      | "runs"
      | "attempts"
      | "nodes"
      | "subagents"
      | "runtimeRequests"
      | "messages"
      | "turnItems"
      | "providerThreads"
    >;
    readonly providerTurn: OrchestrationV2ProviderTurn;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    readonly now: DateTime.Utc;
  }) {
    const attempt = input.projection.attempts.find(
      (candidate) => candidate.id === input.providerTurn.runAttemptId,
    );
    const run = input.projection.runs.find((candidate) => candidate.id === attempt?.runId);
    const rootNode = input.projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
    if (
      attempt === undefined ||
      run === undefined ||
      rootNode === undefined ||
      run.activeAttemptId !== attempt.id ||
      run.status !== "running" ||
      attempt.status === "pending"
    )
      return;
    const emitEvent = emit(input.events, input.command);
    const base = {
      threadId: input.command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: input.now,
    };
    if (input.providerTurn.status === "running") {
      yield* emitEvent({
        ...base,
        type: "provider-turn.updated",
        payload: {
          ...input.providerTurn,
          status: "interrupted",
          completedAt: input.now,
        },
      });
    }
    // An attempt that already ended keeps its status; only its run was left running.
    if (attempt.status === "running") {
      yield* emitEvent({
        ...base,
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          status: "interrupted",
          completedAt: input.now,
        },
      });
    }
    const providerThread = input.projection.providerThreads.find(
      (candidate) => candidate.id === input.providerTurn.providerThreadId,
    );
    if (providerThread?.status === "active" && providerThread.lastRunOrdinal === run.ordinal) {
      yield* emitEvent({
        ...base,
        type: "provider-thread.updated",
        payload: { ...providerThread, status: "idle", updatedAt: input.now },
      });
    }
    for (const message of input.projection.messages) {
      if (message.runId !== run.id || !message.streaming) continue;
      yield* emitEvent({
        ...base,
        ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
        type: "message.updated",
        payload: { ...message, streaming: false, updatedAt: input.now },
      });
    }
    const delegatedNodeIds = new Set(
      input.projection.subagents
        .filter((subagent) => subagent.origin === "app_owned")
        .map((subagent) => subagent.id),
    );
    // A background script outlives the run, with its `exec:` node and its own cards; it ends them.
    const survivingExecItems = input.projection.turnItems.filter(
      (item) =>
        item.runId === run.id &&
        isOrchestrationV2WorkActive(item.status) &&
        codeExecIdOfTurnItem(item) !== undefined,
    );
    const survivingExecIds = new Set(
      survivingExecItems.flatMap((item) => codeExecIdOfTurnItem(item) ?? []),
    );
    const survivingRequests = input.projection.runtimeRequests.filter((request) => {
      if (request.responseCapability.type !== "live") return false;
      const execId = hubExecIdOf(request.responseCapability.providerSessionId);
      return execId !== undefined && survivingExecIds.has(execId);
    });
    const survivingRequestIds = new Set<string>(survivingRequests.map((request) => request.id));
    const survivingNodeIds = new Set<string>([
      ...survivingExecItems.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
      ...survivingRequests.map((request) => request.nodeId),
    ]);
    // Callers load only tool and message items; the request cards close with the requests below.
    const requestCards = yield* projectionStore
      .getThreadRecords(run.threadId, ["turnItems"], {
        turnItemTypes: ["approval_request", "user_input_request"],
        turnItemRunIds: [run.id],
        turnItemStatuses: ["waiting"],
      })
      .pipe(mapDispatchError(input.command));
    const cascaded = yield* RunExecutionService.cascadeTerminalizeRunOwnedSubagents({
      run,
      status: "interrupted",
      completedAt: input.now,
      allocateEventId: () =>
        idAllocator.allocate.event({
          threadId: input.command.threadId,
          commandId: input.command.commandId,
        }),
      open: {
        subagents: new Map(
          input.projection.subagents
            .filter((task) => task.runId === run.id && task.origin !== "app_owned")
            .map((task) => [task.id, task]),
        ),
        nodes: new Map(
          input.projection.nodes
            .filter(
              (node) =>
                node.runId === run.id &&
                !delegatedNodeIds.has(node.id) &&
                !survivingNodeIds.has(node.id),
            )
            .map((node) => [node.id, node]),
        ),
        turnItems: new Map(),
        childTurnItems: new Map(
          [
            ...input.projection.turnItems.filter(
              (item) =>
                item.runId === run.id &&
                (item.type === "assistant_message" || item.type === "reasoning"),
            ),
            ...requestCards.turnItems.filter(
              (item) =>
                !(
                  (item.type === "approval_request" || item.type === "user_input_request") &&
                  survivingRequestIds.has(item.requestId)
                ),
            ),
          ].map((item) => [item.id, item]),
        ),
        linkedChildThreadIds: new Set([run.threadId]),
      },
    }).pipe(mapDispatchError(input.command));
    yield* Ref.update(input.events, (events) => [...events, ...cascaded]);
    for (const request of input.projection.runtimeRequests) {
      if (
        request.status !== "pending" ||
        survivingRequestIds.has(request.id) ||
        !input.projection.nodes.some((node) => node.id === request.nodeId && node.runId === run.id)
      )
        continue;
      yield* emitEvent({
        ...base,
        nodeId: request.nodeId,
        type: "runtime-request.updated",
        payload: {
          ...request,
          status: "cancelled",
          resolvedAt: input.now,
          responseCapability: { type: "not_resumable", reason: "The run was interrupted." },
        },
      });
    }
    if (providerThread !== undefined) {
      yield* emitEvent({
        ...base,
        type: "turn-item.updated",
        payload: makeInterruptResultTurnItem({
          idAllocator,
          run,
          rootNode,
          providerThread,
          reason:
            (input.command.type === "thread.background-work.settle"
              ? input.command.reason
              : undefined) ?? (yield* runInterruptReason(input.command, input.events, run.id)),
          completedAt: input.now,
        }),
      });
    }
    const { delegatedCompletion: _delegatedCompletion, ...runWithoutDelegatedCompletion } = run;
    yield* emitEvent({
      ...base,
      type: "run.updated",
      payload: {
        ...runWithoutDelegatedCompletion,
        status: "interrupted",
        completedAt: input.now,
      },
    });
    const scopeId = rootNode.checkpointScopeId;
    if (scopeId !== null) {
      yield* Ref.update(input.effects, (effects) => [
        ...effects,
        {
          // The id run finalization enqueues for the same attempt.
          id: RunExecutionService.checkpointCaptureEffectId(run.id, run.activeAttemptId),
          commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
          threadId: input.command.threadId,
          request: {
            type: "checkpoint.capture",
            runId: run.id,
            scopeId,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
    // A provider that never sent a terminal event may never answer its steers either.
    // Retire them with the interrupted run so its checkpoint and the next send can start.
    return {
      effectTypes: ["provider-turn.steer", "provider-turn.steer-now"] as const,
      reason: `Run ${run.id} was interrupted during steer delivery.`,
    };
  });

  /** Late tool calls and restart continuations must not outlive Stop. */
  const stopReachedRun = (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    runId: RunId,
  ) => projectionStore.hasRunInterruptRequest(threadId, runId).pipe(mapDispatchError(command));

  // A steer into a compacting turn aborts the compaction unless the provider takes it natively.
  const compactionHoldsSteer = Effect.fn("Orchestrator.compactionHoldsSteer")(function* (
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "providerThreads" | "providerSessions" | "providerTurns"
    >,
    run: OrchestrationV2Run,
    // The automatic release of a steer that already waits on this turn.
    waiting = false,
  ) {
    if (providerTurnCapabilities(projection, run)?.activeSteeringDuringCompaction === true) {
      return false;
    }
    const turn = projection.providerTurns.find(
      (candidate) =>
        candidate.runAttemptId === run.activeAttemptId && candidate.status === "running",
    );
    if (turn === undefined) return false;
    const { turnItems } = yield* projectionStore.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunId: run.id,
      turnItemTypes: ["compaction"],
    });
    // A restarted run keeps the items of the attempt it replaced.
    const compactions = turnItems.filter((item) => item.providerTurnId === turn.id);
    if (compactions.some((item) => item.status === "running")) return true;
    // After a compaction that did not complete the turn may be ending, and a steer promoted
    // into an ended turn is never read. Only the turn's latest compaction completing releases it.
    const latest = compactions.toSorted((left, right) => right.ordinal - left.ordinal)[0];
    return waiting && latest !== undefined && latest.status !== "completed";
  });

  const markStoppedRun = Effect.fnUntraced(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly thread: OrchestrationV2AppThread;
    readonly run: OrchestrationV2Run;
    readonly now: DateTime.Utc;
    readonly cleanup?: true;
  }) {
    const { command, events, thread, run, now } = input;
    if (run.rootNodeId === null || run.providerThreadId === null) return;
    const pendingItems = (yield* Ref.get(events)).flatMap((event) =>
      event.type === "turn-item.updated" ? [event.payload] : [],
    );
    if (
      pendingItems.some((item) => item.runId === run.id && item.type === "run_interrupt_request") ||
      (yield* stopReachedRun(command, thread.id, run.id))
    ) {
      return;
    }
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: thread.id,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      ...(input.cleanup === undefined ? {} : { cleanup: input.cleanup }),
      occurredAt: now,
      payload: {
        id: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-request" }),
        threadId: thread.id,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread, turnItems: pendingItems }),
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: command.reason ?? RUN_STOPPED_BY_USER_REASON,
      },
    });
  });

  const disposeStoppedCompletionCohort = Effect.fn("Orchestrator.disposeStoppedCompletionCohort")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">;
      readonly parentRunId: RunId;
      readonly now: DateTime.Utc;
      readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
    }) {
      const { projection, parentRunId, command, events } = input;
      const parentRun =
        projection.runs.find((run) => run.id === parentRunId) ??
        (yield* projectionStore
          .getRun(command.threadId, parentRunId)
          .pipe(mapDispatchError(command)));
      if (
        parentRun === undefined ||
        (parentRun.delegatedCompletion === undefined &&
          !projection.subagents.some(
            (task) => task.origin === "app_owned" && task.runId === parentRunId,
          ))
      ) {
        return;
      }
      const { subagents } = yield* loadProjectionForCommand(command, ["subagents"], {
        subagentRunIds: [parentRunId],
        omitSettledSubagents: true,
      });
      // Stop can clear an existing delivery or cancel its wake. It never reserves a new one.
      const delivery = parentRun.delegatedCompletion?.delivery;
      const messages =
        delivery == null
          ? []
          : (yield* loadProjectionForCommand(command, ["messages"], {
              messageIds: [delivery.messageId],
              messageRoles: ["user"],
            })).messages;
      const wake = completionDeliveryRun({ runs: projection.runs, messages }, delivery);
      const cancellation =
        wake?.status === "queued"
          ? yield* loadProjectionForCommand(command, ["nodes", "attempts"], {
              nodeIds: wake.rootNodeId === null ? [] : [wake.rootNodeId],
              attemptIds: wake.activeAttemptId === null ? [] : [wake.activeAttemptId],
            })
          : { nodes: [], attempts: [] };
      const base: OrchestrationV2ThreadProjection = {
        ...emptyProjection({
          payload: projection.thread,
          occurredAt: projection.thread.updatedAt,
        }),
        ...cancellation,
        runs: wake === undefined || wake.id === parentRunId ? [parentRun] : [parentRun, wake],
        subagents,
        messages,
      };
      const pending = (yield* Ref.get(events)).filter(
        (event) => event.threadId === command.threadId,
      );
      yield* disposeDelegatedCompletionCohort({
        ...input,
        projection: pending.reduce(applyToProjection, base),
        disposition: "stopped",
      });
    },
  );

  const holdStoppedThread = Effect.fn("Orchestrator.holdStoppedThread")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">;
    readonly cohortRunIds: ReadonlyArray<RunId>;
    readonly now: DateTime.Utc;
  }) {
    const emitEvent = emit(input.events, input.command);
    const { runs, subagents } = input.projection;
    let { thread } = input.projection;
    let recovery = thread.limitRecovery;
    const latest = latestExecutedRun(runs);
    if (latest?.status === "failed") {
      const { turnItems } = yield* projectionStore
        .getThreadRecords(thread.id, ["turnItems"], {
          turnItemTypes: ["error"],
          turnItemRunIds: [latest.id],
        })
        .pipe(mapDispatchError(input.command));
      const failure = latestRootProviderFailure(latest, turnItems);
      if (
        failure?.class === "usage_limit" &&
        failure.resetAt != null &&
        Number.isFinite(Date.parse(failure.resetAt)) &&
        (recovery?.runId !== latest.id || recovery.resetAt !== failure.resetAt)
      ) {
        recovery = {
          runId: latest.id,
          resetAt: failure.resetAt,
          autoResume: false,
          snooze: false,
        };
      }
    }
    if (recovery && (recovery !== thread.limitRecovery || recovery.autoResume)) {
      thread = {
        ...thread,
        limitRecovery: {
          ...recovery,
          autoResume: false,
          requestId: input.command.commandId,
        },
        updatedAt: input.now,
      };
      yield* emitEvent({
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: input.now,
        payload: thread,
      });
    }
    const queuedRuns = runs.filter((run) => run.status === "queued");
    const queuedMessages =
      queuedRuns.length === 0
        ? []
        : (yield* projectionStore
            .getThreadRecords(thread.id, ["messages"], {
              messageIds: queuedRuns.map((run) => run.userMessageId),
            })
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: thread.id, cause }),
              ),
            )).messages;
    const bufferedMessageIds = new Set(
      queuedMessages.filter(isBufferedProviderNotification).map((message) => message.id),
    );
    for (const run of runs) {
      // A resumed queue can have a lower ordinal than a pending continuation source.
      // Stop must reach those sources even when interrupting the resumed run succeeds.
      if (
        stopChecksRestartContinuation(run) &&
        (yield* awaitsRestartContinuation(run).pipe(mapDispatchError(input.command)))
      ) {
        yield* markStoppedRun({ ...input, thread, run });
      }
      if (run.status !== "queued") continue;
      if (bufferedMessageIds.has(run.userMessageId)) {
        yield* dispatchQueuedRunCancel(
          {
            type: "queued-run.cancel",
            commandId: input.command.commandId,
            threadId: thread.id,
            runId: run.id,
          },
          input.events,
        );
        continue;
      }
      if (run.queueHeld === true) continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: thread.id,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: input.now,
        payload: { ...run, queueHeld: true },
      });
    }
    const pullRequests = thread.pullRequests ?? [];
    if (pullRequests.some((link) => link.watch !== undefined)) {
      const stoppedAt = DateTime.formatIso(input.now);
      yield* emitEvent({
        type: "thread.pull-request-synced",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...thread,
          pullRequests: pullRequests.map((link) =>
            link.watch === undefined
              ? link
              : withPullRequestWatch({ ...link, watch: { ...link.watch, stoppedAt } }, undefined),
          ),
        },
      });
    }
    const cohortRunIds = new Set(input.cohortRunIds);
    for (const run of runs) {
      if (run.delegatedCompletion?.delivery != null) cohortRunIds.add(run.id);
    }
    for (const task of subagents) {
      const delivery = task.completionDelivery?.state;
      if (
        task.origin === "app_owned" &&
        task.runId !== null &&
        delivery !== "acknowledged" &&
        delivery !== "delivered" &&
        delivery !== "disposed"
      ) {
        cohortRunIds.add(task.runId);
      }
    }
    // Each disposal reads the events the ones before it wrote.
    for (const parentRunId of cohortRunIds) {
      yield* disposeStoppedCompletionCohort({
        command: input.command,
        events: input.events,
        projection: input.projection,
        parentRunId,
        now: input.now,
      });
    }
    yield* closePendingLinkRequests({ ...input, threadId: thread.id });
    // Stop ends every background script, whichever run or provider started it.
    yield* endActiveCodeExecs({ ...input, threadId: thread.id });
  });

  const dispatchInterruptUnresponsive = Effect.fn("Orchestrator.dispatchInterruptUnresponsive")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "thread.interrupt.unresponsive" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { providerTurn } = yield* projectionStore
        .getProviderControlContext(command.threadId, {
          providerThreadId: command.providerThreadId,
          providerTurnId: command.providerTurnId,
        })
        .pipe(mapDispatchError(command));
      if (providerTurn?.runAttemptId == null) return;
      const { attempts } = yield* projectionStore
        .getThreadRecords(command.threadId, ["attempts"], {
          attemptIds: [providerTurn.runAttemptId],
        })
        .pipe(mapDispatchError(command));
      const attempt = attempts.find((candidate) => candidate.id === providerTurn.runAttemptId);
      if (attempt === undefined) return;
      const { runs } = yield* projectionStore
        .getThreadRecords(command.threadId, ["runs"], {
          runIds: [attempt.runId],
        })
        .pipe(mapDispatchError(command));
      const run = runs.find((candidate) => candidate.activeAttemptId === providerTurn.runAttemptId);
      // A settled run still counts: Stop may have targeted its background work.
      if (run === undefined) return;
      const { turnItems } = yield* projectionStore
        .getThreadRecords(command.threadId, ["turnItems"], {
          turnItemTypes: ["run_interrupt_request", "run_interrupt_result"],
          turnItemStatuses: ["completed", "interrupted"],
          turnItemRunIds: [run.id],
        })
        .pipe(mapDispatchError(command));
      // A provider that stopped late already wrote the result; it needs no Force stop.
      if (turnItems.some((item) => item.type === "run_interrupt_result")) return;
      const request = turnItems.find((item) => item.type === "run_interrupt_request");
      if (request?.type !== "run_interrupt_request" || request.unresponsiveAt !== undefined) return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        ...(request.nodeId === null ? {} : { nodeId: request.nodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...request, unresponsiveAt: now, updatedAt: now },
      });
    },
  );

  const dispatchBackgroundWorkSettle = Effect.fn("Orchestrator.dispatchBackgroundWorkSettle")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "thread.background-work.settle" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["subagents", "turnItems", "providerThreads"],
        {
          turnItemTypes: [
            "command_execution",
            "dynamic_tool",
            "subagent",
            "assistant_message",
            "reasoning",
          ],
          turnItemStatuses: ["pending", "running", "waiting"],
        },
      );
      if (command.subagent !== undefined) {
        const outcome = command.subagent.outcome;
        const subagent = projection.subagents.find((task) => task.id === command.subagent?.id);
        if (
          subagent?.origin !== "provider_native" ||
          !["pending", "running", "waiting"].includes(subagent.status) ||
          (subagent.startedAt !== null &&
            DateTime.toEpochMillis(subagent.startedAt) >
              DateTime.toEpochMillis(command.subagent.stoppedAt))
        )
          return;
        const now = yield* DateTime.now;
        const allocateEventId = () =>
          idAllocator.allocate.event({
            threadId: command.threadId,
            commandId: command.commandId,
          });
        const { nodes } = yield* loadProjectionForCommand(command, ["nodes"], {
          nodeIds: [subagent.id],
        });
        const ended = yield* endOrphanedNativeSubagent({
          projection: { ...projection, nodes },
          subagentId: subagent.id,
          result: outcome.result,
          status: outcome.status,
          completedAt: outcome.completedAt,
          now,
          emitted: yield* Ref.get(events),
          allocateEventId,
        }).pipe(mapDispatchError(command));
        yield* Ref.update(events, (current) => [...current, ...ended]);
        if (subagent.childThreadId !== null) {
          const child = yield* projectionStore
            .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
              turnItemRunIds: [null],
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
              mapDispatchError(command),
            );
          if (child !== null) {
            const childEnded = yield* endRunlessRootTurns({
              threadId: subagent.childThreadId,
              providerInstanceId: subagent.providerInstanceId,
              projection: child,
              status: outcome.status,
              completedAt: outcome.completedAt,
              now,
              emitted: yield* Ref.get(events),
              allocateEventId,
            }).pipe(mapDispatchError(command));
            yield* Ref.update(events, (current) => [...current, ...childEnded]);
          }
        }
        return;
      }
      const {
        providerTurns: [providerTurn],
      } = yield* loadProjectionForCommand(command, ["providerTurns"], {
        providerTurnIds: [command.providerTurnId],
      });
      if (providerTurn?.runAttemptId == null) return;
      const { attempts } = yield* loadProjectionForCommand(command, ["attempts"], {
        attemptIds: [providerTurn.runAttemptId],
      });
      const attempt = attempts[0];
      if (attempt === undefined) return;
      const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
        stopRunIds: [
          attempt.runId,
          ...projection.turnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
        ],
      });
      const stoppedRun = runs.find((run) => run.id === attempt.runId);
      if (
        stoppedRun === undefined ||
        (isLiveRun(stoppedRun) && stoppedRun.activeAttemptId !== attempt.id)
      )
        return;
      const now = yield* DateTime.now;
      let cancellation:
        | {
            readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
            readonly reason: string;
          }
        | undefined;
      if (stoppedRun.status === "running") {
        const settlement = yield* loadProjectionForCommand(
          command,
          ["messages", "nodes", "runtimeRequests"],
          {
            messageRunIds: [stoppedRun.id],
            messageRoles: ["assistant"],
            nodeRunId: stoppedRun.id,
            omitSettledLeafNodes: true,
            runtimeRequestStatuses: ["pending"],
          },
        );
        cancellation = yield* settleInterruptedRun({
          command,
          projection: { ...projection, ...settlement, runs, attempts },
          providerTurn,
          events,
          effects,
          now,
        });
      }
      // A new turn may have started since Stop; its work is not this Stop's.
      if (runs.some((run) => run.id !== stoppedRun.id && isLiveRun(run))) {
        return cancellation;
      }
      const { nodes } = yield* loadProjectionForCommand(command, ["nodes"], {
        nodeIds: [
          ...new Set(
            projection.turnItems.flatMap((item) => [
              ...(item.nodeId === null ? [] : [item.nodeId]),
              ...(item.type === "subagent" ? [item.subagentId] : []),
            ]),
          ),
        ],
      });
      yield* settleBackgroundWork({
        command,
        events,
        projection: { ...projection, runs, nodes },
        stoppedProviderThreadId: command.providerThreadId,
        stoppedRun,
        now,
      });
      return cancellation;
    },
  );

  const dispatchSubagentStop = Effect.fn("Orchestrator.dispatchSubagentStop")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "subagent.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, [
      "runs",
      "subagents",
      "providerThreads",
      "providerTurns",
    ]);
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const subagent = projection.subagents.find((candidate) => candidate.id === command.subagentId);
    // User Stop cancels app-owned tasks with no bound child run unless they are the child's
    // original task, regardless of other child work. Bound runs keep their settlement path
    // because results may still arrive; the client's next child stop interrupts the run.
    // Rewrite ended tasks so clients with stale copies see them end.
    if (
      subagent?.origin === "app_owned" &&
      subagent.childThreadId !== null &&
      subagent.runId === command.runId
    ) {
      const childThreadId = subagent.childThreadId;
      const child = yield* projectionStore.getThreadRecords(childThreadId, ["runs"]).pipe(
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      );
      const active = isOrchestrationV2WorkActive(subagent.status);
      if (
        active &&
        child !== null &&
        ((child.thread.forkedFrom?.type === "node" &&
          child.thread.forkedFrom.nodeId === subagent.id) ||
          child.runs.some((run) => run.delegatedTaskId === subagent.id))
      )
        return;
      const records = yield* loadProjectionForCommand(command, ["nodes", "turnItems"], {
        turnItemTypes: ["subagent"],
        turnItemRunIds: [subagent.runId],
        omitSettledLeafNodes: true,
      });
      const now = yield* DateTime.now;
      return yield* writeAppOwnedTask({
        command,
        events,
        task: active ? cancelledAppOwnedTask(subagent, now) : subagent,
        nodes: records.nodes,
        turnItems: records.turnItems,
        now,
      });
    }
    if (
      subagent?.origin === "app_owned" &&
      subagent.childThreadId === null &&
      subagent.remoteChild !== undefined &&
      subagent.runId === command.runId
    ) {
      // A peer-delegated task ends here; its follower then stops the thread in the linked environment.
      return yield* subagent.result === null
        ? dispatchRemoteDelegatedTaskComplete(
            {
              type: "delegated_task.remote.complete",
              commandId: command.commandId,
              parentThreadId: command.threadId,
              taskId: subagent.id,
              status: "interrupted",
              result: "Stopped.",
            },
            events,
          )
        : dispatchRemoteDelegatedTaskStop(
            {
              type: "delegated_task.remote.stop",
              commandId: command.commandId,
              parentThreadId: command.threadId,
              taskId: subagent.id,
            },
            events,
          );
    }
    if (
      subagent === undefined ||
      subagent.runId !== command.runId ||
      subagent.origin !== "provider_native" ||
      subagent.driver !== "claudeAgent" ||
      subagent.nativeTaskRef?.strength !== "strong" ||
      subagent.nativeTaskRef.nativeId === null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The requested native subagent cannot be stopped on this run.",
      });
    }
    if (!["pending", "running", "waiting"].includes(subagent.status)) return;
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === run?.providerThreadId,
    );
    const providerTurn = projection.providerTurns.findLast(
      (candidate) => candidate.providerThreadId === providerThread?.id,
    );
    if (
      providerThread?.providerSessionId == null ||
      providerTurn === undefined ||
      providerThread.driver !== subagent.driver ||
      providerThread.providerInstanceId !== subagent.providerInstanceId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The requested native subagent has no owning provider session.",
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    const nativeTaskId = subagent.nativeTaskRef.nativeId;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "subagent.updated",
      threadId: command.threadId,
      runId: command.runId,
      nodeId: subagent.id,
      providerInstanceId: subagent.providerInstanceId,
      occurredAt: now,
      payload: { ...subagent, updatedAt: now },
    });
    yield* Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${command.commandId}:subagent.stop:${subagent.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-turn.interrupt",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
          subagent: { id: subagent.id, nativeTaskId },
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
    return;
  });

  const dispatchRunInterrupt = Effect.fn("Orchestrator.dispatchRunInterrupt")(function* (
    command: RunInterruptCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { turnItems } = yield* loadProjectionForCommand(command, ["turnItems"], {
      turnItemTypes: [
        "command_execution",
        "dynamic_tool",
        "subagent",
        "assistant_message",
        "reasoning",
      ],
      turnItemStatuses: ["pending", "running", "waiting"],
    });
    const records = yield* loadProjectionForCommand(
      command,
      ["runs", "providerThreads", "attempts", "subagents", "runtimeRequests"],
      {
        // Still-open work can belong to an earlier run than the one Stop targets.
        stopRunIds: [
          command.runId,
          ...turnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
        ],
        runtimeRequestStatuses: ["pending"],
      },
    );
    const projection = { ...records, turnItems };
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const {
      nodes: [rootNode],
    } = yield* loadProjectionForCommand(command, ["nodes"], {
      nodeIds: run?.rootNodeId == null ? [] : [run.rootNodeId],
    });
    const providerThread =
      run?.providerThreadId === null
        ? undefined
        : projection.providerThreads.find((candidate) => candidate.id === run?.providerThreadId);
    if (run === undefined || rootNode === undefined || providerThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not interruptible.`,
      });
    }
    const { providerTurns } = yield* loadProjectionForCommand(command, ["providerTurns"], {
      providerTurnAttemptIds: [
        ...(run.activeAttemptId === null ? [] : [run.activeAttemptId]),
        ...projection.attempts
          .filter((attempt) => attempt.runId === run.id)
          .map((attempt) => attempt.id),
      ],
    });
    const hasBackgroundWork =
      run?.id === latestExecutedRun(projection.runs)?.id &&
      derivePendingBackgroundWork({
        latestRun: run,
        providerThreads: projection.providerThreads,
        turnItems: projection.turnItems,
        activeProviderThreadId: projection.thread.activeProviderThreadId,
        runs: projection.runs,
      }).length > 0;
    // A failed start has no provider turn. Background work still belongs
    // to the provider thread, so Stop reaches its latest accepted turn.
    const providerTurn =
      providerTurns.findLast(
        (candidate) =>
          candidate.runAttemptId === run.activeAttemptId &&
          (run.status === "running" || candidate.status === "running" || hasBackgroundWork),
      ) ??
      (hasBackgroundWork
        ? (yield* loadProjectionForCommand(command, ["providerTurns"], {
            providerTurnThreadIds: [providerThread.id],
            latestProviderTurnOnly: true,
          })).providerTurns[0]
        : undefined);
    const now = yield* DateTime.now;
    const {
      messages: [completionMessage],
    } = yield* loadProjectionForCommand(command, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const completionCohortRunId = completionMessage?.delegatedCompletion?.parentRunId ?? run.id;
    const stopRemainingWork = () =>
      (command.holdQueue === true
        ? holdStoppedThread({
            command,
            events,
            projection,
            cohortRunIds: [completionCohortRunId],
            now,
          })
        : Effect.gen(function* () {
            for (const parentRunId of new Set([completionCohortRunId, run.id])) {
              yield* disposeStoppedCompletionCohort({
                command,
                events,
                projection,
                parentRunId,
                now,
                ...(parentRunId !== run.id && completionMessage?.delegatedCompletion !== undefined
                  ? { interruptedWakeTaskIds: completionMessage.delegatedCompletion.taskIds }
                  : {}),
              });
            }
          })
      ).pipe(
        Effect.andThen(
          dismissPendingSecretRequests({
            command,
            events,
            run,
            now,
          }),
        ),
      );

    const emitEvent = emit(events, command);
    const interruptRequestItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.runSignalTurnItem({
        runId: run.id,
        signal: "interrupt-request",
      }),
      threadId: command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerThreadId: providerThread.id,
      providerTurnId: providerTurn?.id ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* nextTurnItemOrdinal(projection),
      status: "completed",
      title: "Interrupt requested",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "run_interrupt_request",
      message: command.reason ?? RUN_STOPPED_BY_USER_REASON,
    };

    const otherProviderInterrupts: Array<PendingOrchestrationEffectV2> = [];
    if (hasBackgroundWork || command.holdQueue === true) {
      const runsById = new Map(projection.runs.map((candidate) => [candidate.id, candidate]));
      const backgroundItems = pendingBackgroundTurnItems(projection);
      const { providerTurns: backgroundTurns } = yield* loadProjectionForCommand(
        command,
        ["providerTurns"],
        {
          providerTurnIds: backgroundItems.flatMap((item) =>
            item.providerTurnId === null ? [] : [item.providerTurnId],
          ),
        },
      );
      // Interrupt each provider thread at its latest pending turn so settlement covers all its work.
      // Use the item's provider turn: native subagent items name the child thread but the parent turn,
      // and interrupting the parent turn reaches the subagent.
      const latestTurnByProviderThread = new Map<
        OrchestrationV2ProviderThread["id"],
        {
          readonly turn: (typeof backgroundTurns)[number];
          readonly owner: OrchestrationV2Run | undefined;
        }
      >();
      for (const item of backgroundItems) {
        const turn = backgroundTurns.find((candidate) => candidate.id === item.providerTurnId);
        if (turn === undefined || turn.providerThreadId === providerThread.id) continue;
        const owner = item.runId === null ? undefined : runsById.get(item.runId);
        const latest = latestTurnByProviderThread.get(turn.providerThreadId);
        if (
          latest === undefined ||
          (owner !== undefined && (latest.owner === undefined || runRanAfter(owner, latest.owner)))
        ) {
          latestTurnByProviderThread.set(turn.providerThreadId, { turn, owner });
        }
      }
      for (const { turn } of latestTurnByProviderThread.values()) {
        const owner = projection.providerThreads.find(
          (candidate) => candidate.id === turn.providerThreadId,
        );
        if (owner === undefined || owner.providerSessionId === null) continue;
        const ownerSession = yield* providerSessions
          .get(owner.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(ownerSession)) continue;
        otherProviderInterrupts.push({
          id: `effect:${command.commandId}:provider-turn.interrupt:${turn.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: owner.providerSessionId,
            providerThreadId: owner.id,
            providerTurnId: turn.id,
          },
        });
      }
    }

    if (
      providerTurn === undefined &&
      (run.status === "preparing" || run.status === "starting" || run.status === "running")
    ) {
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      if (attempt === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} has no active attempt to interrupt.`,
        });
      }
      const interruptResultItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.runSignalTurnItem({
          runId: run.id,
          signal: "interrupt-result",
        }),
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: interruptRequestItem.id,
        ordinal: interruptRequestItem.ordinal + 1,
        status: "interrupted",
        title: "Interrupted",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_result",
        message: "Run interrupted before provider start",
      };
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptRequestItem,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptResultItem,
      });
      const preparationItem = projection.turnItems.find(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> =>
          candidate.runId === run.id &&
          candidate.type === "command_execution" &&
          candidate.input === WORKSPACE_PREPARATION_INPUT &&
          candidate.status === "running",
      );
      if (preparationItem !== undefined) {
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: command.threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...preparationItem,
            status: "interrupted",
            title: "Workspace preparation interrupted",
            output: command.reason ?? "Interrupted before provider start",
            completedAt: now,
            updatedAt: now,
          },
        });
      }
      yield* emitEvent({
        type: "run-attempt.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...attempt, status: "interrupted", completedAt: now },
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...rootNode, status: "interrupted", completedAt: now },
      });
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, status: "interrupted", completedAt: now },
      });
      // Stop cancels a pending restart, so it must end the turn that restart could not stop.
      const supersededTurn = providerTurns.findLast(
        (candidate) =>
          candidate.status === "running" &&
          projection.attempts.some(
            (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
          ),
      );
      const supersededOwner =
        supersededTurn === undefined
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === supersededTurn.providerThreadId,
            );
      if (
        supersededTurn !== undefined &&
        supersededOwner !== undefined &&
        supersededOwner.providerSessionId !== null &&
        Option.isSome(
          yield* providerSessions
            .get(supersededOwner.providerSessionId)
            .pipe(Effect.orElseSucceed(() => Option.none())),
        )
      ) {
        const id = `effect:${command.commandId}:provider-turn.interrupt:${supersededTurn.id}`;
        if (!otherProviderInterrupts.some((effect) => effect.id === id)) {
          otherProviderInterrupts.push({
            id,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "provider-turn.interrupt",
              providerSessionId: supersededOwner.providerSessionId,
              providerThreadId: supersededOwner.id,
              providerTurnId: supersededTurn.id,
            },
          });
        }
      }
      yield* stopRemainingWork();
      const scopeId = rootNode.checkpointScopeId;
      yield* Ref.update(effects, (existing) => [
        ...existing,
        ...otherProviderInterrupts,
        ...(scopeId === null
          ? []
          : [
              {
                id: `effect:checkpoint.capture:${run.id}`,
                commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
                threadId: command.threadId,
                request: { type: "checkpoint.capture", runId: run.id, scopeId },
              } satisfies PendingOrchestrationEffectV2,
            ]),
      ]);
      return {
        effectTypes: ["provider-turn.start", "provider-turn.restart"],
        reason: `Run ${run.id} was interrupted before its provider turn started.`,
      } satisfies {
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
    }

    if (providerTurn === undefined) {
      // Force stop picked this run before it settled; one that ended meanwhile has nothing to stop.
      if (
        command.allowAlreadySettled === true &&
        !hasBackgroundWork &&
        !isActiveRun(run) &&
        run.status !== "queued"
      ) {
        return;
      }
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not interruptible.`,
      });
    }
    const sessionOption =
      providerThread.providerSessionId === null
        ? Option.none()
        : yield* providerSessions.get(providerThread.providerSessionId).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProviderAdapterError({
                  commandId: command.commandId,
                  providerInstanceId: run.providerInstanceId,
                  cause,
                }),
            ),
          );
    if (Option.isNone(sessionOption)) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptRequestItem,
      });
      yield* stopRemainingWork();
      const settlementRun = projection.attempts.find(
        (candidate) => candidate.id === providerTurn.runAttemptId,
      );
      let cancellation:
        | {
            readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
            readonly reason: string;
          }
        | undefined;
      if (settlementRun !== undefined) {
        const settlement = yield* loadProjectionForCommand(command, ["nodes", "messages"], {
          nodeRunId: settlementRun.runId,
          messageRunIds: [settlementRun.runId],
          omitSettledLeafNodes: true,
        });
        cancellation = yield* settleInterruptedRun({
          command,
          projection: { ...projection, nodes: settlement.nodes, messages: settlement.messages },
          providerTurn,
          events,
          effects,
          now,
        });
      }
      const { nodes } = yield* loadProjectionForCommand(command, ["nodes"], {
        nodeIds: turnItems.flatMap((item) => (item.type === "subagent" ? [item.subagentId] : [])),
      });
      yield* settleBackgroundWork({
        command,
        events,
        projection: { ...projection, nodes },
        stoppedProviderThreadId: providerThread.id,
        stoppedRun: run,
        now,
      });
      yield* Ref.update(effects, (existing) => [...existing, ...otherProviderInterrupts]);
      return cancellation;
    }
    if (providerThread.providerSessionId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Provider thread ${providerThread.id} has no active provider session.`,
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    yield* mapDispatchError(command)(
      commandPolicy.ensureInterrupt({
        commandId: command.commandId,
        threadId: command.threadId,
        providerInstanceId: run.providerInstanceId,
        capabilities: sessionOption.value.providerSession.capabilities,
      }),
    );

    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: interruptRequestItem,
    });
    yield* stopRemainingWork();
    yield* Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${command.commandId}:provider-turn.interrupt:${providerTurn.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-turn.interrupt",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
        },
      } satisfies PendingOrchestrationEffectV2,
      ...otherProviderInterrupts,
    ]);
    return undefined;
  });

  /** Writes a parent's app-owned task, and sets its node and turn items to the task's status. */
  const writeAppOwnedTask = Effect.fn("Orchestrator.writeAppOwnedTask")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" | "subagent.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly task: OrchestrationV2Subagent;
    readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly now: DateTime.Utc;
  }) {
    const { command, task, now } = input;
    // Only ever ends a task nothing is running, so none of this is thread activity.
    const emitEvent = emit(input.events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.threadId,
      nodeId: task.id,
      cleanup: true,
      occurredAt: now,
      payload: task,
    });
    const node = input.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined)
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        nodeId: node.id,
        cleanup: true,
        occurredAt: now,
        payload: { ...node, status: task.status, completedAt: task.completedAt },
      });
    for (const item of input.turnItems) {
      if (item.type !== "subagent" || item.subagentId !== task.id) continue;
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        nodeId: task.id,
        cleanup: true,
        occurredAt: now,
        payload: { ...item, status: task.status, completedAt: task.completedAt, updatedAt: now },
      });
    }
  });

  const cancelIdleOrphans = Effect.fn("Orchestrator.cancelIdleOrphans")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "subagents" | "turnItems">;
    }) {
      const { command, events, projection } = input;
      const pending = yield* Ref.get(events);
      const children = new Map<
        ThreadId,
        ProjectionRecords<"runs" | "providerThreads" | "runtimeRequests" | "turnItems"> | null
      >();
      const idleChildren = new Map<ThreadId, boolean>();
      let nodes: ReadonlyArray<OrchestrationV2ExecutionNode> | undefined;
      for (const recorded of projection.subagents) {
        const updated = pending.findLast(
          (event) => event.type === "subagent.updated" && event.payload.id === recorded.id,
        );
        const task = updated?.type === "subagent.updated" ? updated.payload : recorded;
        if (
          task.origin !== "app_owned" ||
          task.childThreadId === null ||
          !isOrchestrationV2WorkActive(task.status)
        )
          continue;
        const childThreadId = task.childThreadId;
        const child = children.has(childThreadId)
          ? (children.get(childThreadId) ?? null)
          : yield* projectionStore
              .getThreadRecords(
                childThreadId,
                ["runs", "providerThreads", "runtimeRequests", "turnItems"],
                {
                  turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
                  turnItemStatuses: ["pending", "running", "waiting"],
                },
              )
              .pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                }),
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
                ),
              );
        children.set(childThreadId, child);
        if (child === null) continue;
        if (
          child.thread.lineage.parentThreadId !== command.threadId ||
          child.thread.lineage.relationshipToParent !== "subagent" ||
          (child.thread.forkedFrom?.type === "node" &&
            child.thread.forkedFrom.nodeId === task.id) ||
          child.runs.some((run) => run.delegatedTaskId === task.id)
        )
          continue;
        const idle =
          idleChildren.get(task.childThreadId) ??
          (!child.runs.some((run) => run.status === "queued" || isActiveRun(run)) &&
            !child.providerThreads.some(
              (thread) =>
                thread.status === "active" || (thread.pendingBackgroundTasks?.length ?? 0) > 0,
            ) &&
            !child.runtimeRequests.some((request) => request.status === "pending") &&
            child.turnItems.length === 0 &&
            Option.isNone(yield* Effect.findFirst(child.runs, awaitsRestartContinuation)));
        idleChildren.set(task.childThreadId, idle);
        if (!idle) continue;
        // Stop can cancel an idle orphan without guessing which completed run owned its result.
        const now = yield* DateTime.now;
        nodes ??= (yield* projectionStore.getThreadRecords(command.threadId, ["nodes"], {
          nodeIds: projection.subagents.map((subagent) => subagent.id),
        })).nodes;
        yield* writeAppOwnedTask({
          command,
          events,
          task: cancelledAppOwnedTask(task, now),
          nodes,
          turnItems: projection.turnItems,
          now,
        });
      }
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isOrchestratorProjectionError(cause)
            ? cause
            : new OrchestratorProjectionError({ threadId: input.command.threadId, cause }),
        ),
      ),
  );

  /** Puts a queued command first and, given a target, stops the run in its way. */
  const stopRunForQueuedCommand = Effect.fn("Orchestrator.stopRunForQueuedCommand")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;
      readonly queuedRunId: RunId;
      readonly targetRunId: RunId | undefined;
      readonly reason: string;
      readonly now: DateTime.Utc;
    }) {
      const { command, events, effects, projection, now, targetRunId } = input;
      const others = queuedRunsInDeliveryOrder(projection).filter(
        (run) => run.id !== input.queuedRunId && !isAutomaticCompletionRun(projection, run),
      );
      for (const [index, run] of others.entries()) {
        const queuePosition = index + 2;
        if (run.queuePosition === queuePosition) continue;
        yield* emit(
          events,
          command,
        )({
          type: "run.updated",
          threadId: command.threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, queuePosition },
        });
      }
      if (targetRunId === undefined) return undefined;
      const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const interrupted = yield* Effect.exit(
        dispatchRunInterrupt(
          {
            type: "run.interrupt",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: targetRunId,
            reason: input.reason,
          },
          interruptEvents,
          interruptEffects,
        ),
      );
      // A failed interrupt may have written part of its events, so they are kept apart.
      // The queued command then waits for the turn to end.
      if (Exit.isFailure(interrupted)) {
        yield* Effect.logWarning("queued command could not stop the running turn", {
          threadId: command.threadId,
          runId: targetRunId,
          cause: interrupted.cause,
        });
        return undefined;
      }
      const written = yield* Ref.get(interruptEvents);
      const enqueued = yield* Ref.get(interruptEffects);
      yield* Ref.update(events, (existing) => [...existing, ...written]);
      yield* Ref.update(effects, (existing) => [...existing, ...enqueued]);
      // Like Stop: a run stopped before its provider started also abandons that start.
      return interrupted.value;
    },
  );

  const dispatchThreadStop = Effect.fn("Orchestrator.dispatchThreadStop")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { turnItems } = yield* loadProjectionForCommand(command, ["turnItems"], {
      turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
      turnItemStatuses: ["pending", "running", "waiting"],
    });
    const records = yield* loadProjectionForCommand(
      command,
      ["runs", "providerThreads", "subagents"],
      {
        stopRunIds: turnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
      },
    );
    const projection = { ...records, turnItems };
    if (projection.thread.deletedAt !== null) return undefined;
    // Queued after the interrupt, since a thread's effects run in order.
    const stopDelegatedTasks =
      command.stopDelegatedTasks === false ||
      !projection.subagents.some(
        (task) =>
          task.origin === "app_owned" &&
          (task.childThreadId !== null || task.remoteChild !== undefined),
      )
        ? Effect.void
        : Ref.update(effects, (existing) => [...existing, delegatedTasksStopEffect(command)]);
    const executed = latestExecutedRun(projection.runs);
    const target =
      projection.runs.findLast(
        (run) =>
          run.status === "preparing" || run.status === "starting" || run.status === "running",
      ) ??
      (executed !== null &&
      derivePendingBackgroundWork({
        latestRun: executed,
        providerThreads: projection.providerThreads,
        turnItems: projection.turnItems,
        activeProviderThreadId: projection.thread.activeProviderThreadId,
        runs: projection.runs,
      }).length > 0
        ? executed
        : undefined);
    if (target !== undefined) {
      const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const interrupted = yield* Effect.exit(
        dispatchRunInterrupt(
          {
            type: "run.interrupt",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: target.id,
            holdQueue: true,
            ...(command.reason === undefined ? {} : { reason: command.reason }),
          },
          interruptEvents,
          interruptEffects,
        ),
      );
      // A failed interrupt may have written part of its events, so they are kept apart.
      if (Exit.isSuccess(interrupted)) {
        const written = yield* Ref.get(interruptEvents);
        const enqueued = yield* Ref.get(interruptEffects);
        yield* Ref.update(events, (existing) => [...existing, ...written]);
        yield* Ref.update(effects, (existing) => [...existing, ...enqueued]);
        yield* cancelIdleOrphans({ command, events, projection });
        yield* stopDelegatedTasks;
        const stopReason = command.reason ?? RUN_STOPPED_BY_USER_REASON;
        const interruptEffectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]> =
          interrupted.value?.effectTypes ?? [];
        return interrupted.value === undefined
          ? {
              effectTypes: ["provider-runtime.continue"] as const,
              reason: stopReason,
            }
          : interruptEffectTypes.includes("provider-runtime.continue")
            ? interrupted.value
            : {
                ...interrupted.value,
                effectTypes: [...interruptEffectTypes, "provider-runtime.continue"] as const,
              };
      }
      yield* Effect.logWarning("thread.stop could not interrupt the running turn", {
        threadId: command.threadId,
        runId: target.id,
        cause: interrupted.cause,
      });
    }
    const now = yield* DateTime.now;
    // Record that Stop reached the turn it could not interrupt and the thread's last executed
    // run, so a late tool call from their agent starts nothing.
    const reached = new Map<RunId, OrchestrationV2Run>();
    if (target !== undefined) reached.set(target.id, target);
    if (executed !== null && !hasLiveRun({ runs: [executed] })) reached.set(executed.id, executed);
    for (const run of reached.values()) {
      // The record still stops a late tool call, but a run that ended with nothing left to
      // continue loses no work to Stop, so the thread's activity time stays.
      const ended =
        run.id !== target?.id &&
        !(yield* awaitsRestartContinuation(run).pipe(mapDispatchError(command)));
      yield* markStoppedRun({
        command,
        events,
        thread: projection.thread,
        run,
        now,
        ...(ended ? { cleanup: true as const } : {}),
      });
    }
    // Record and item are written together, so an active record without a live item lost its end.
    const staleNative = (target === undefined ? projection.subagents : []).filter(
      (subagent) =>
        subagent.origin === "provider_native" &&
        subagent.runId !== null &&
        isOrchestrationV2WorkActive(subagent.status) &&
        !projection.turnItems.some(
          (item) => item.type === "subagent" && item.subagentId === subagent.id,
        ),
    );
    if (staleNative.length > 0) {
      const { nodes } = yield* projectionStore
        .getThreadRecords(command.threadId, ["nodes"], {
          nodeIds: staleNative.map((subagent) => subagent.id),
        })
        .pipe(mapDispatchError(command));
      const threadProjection = {
        nodes,
        subagents: projection.subagents,
        turnItems: projection.turnItems,
      };
      yield* endNativeSubagentTrees({
        command,
        events,
        dying: staleNative.map((subagent) => ({
          projection: threadProjection,
          subagent: nativeSubagentRef(subagent),
        })),
        childThreadIds: new Set(),
        now,
        cleanup: true,
      });
    }
    yield* holdStoppedThread({ command, events, projection, cohortRunIds: [], now });
    yield* cancelIdleOrphans({ command, events, projection });
    yield* stopDelegatedTasks;
    const unsettledContinuations = yield* effectOutbox
      .listUnsettledContinuations(command.threadId)
      .pipe(mapDispatchError(command));
    return unsettledContinuations.length > 0
      ? {
          effectTypes: ["provider-runtime.continue"] as const,
          reason: command.reason ?? RUN_STOPPED_BY_USER_REASON,
        }
      : undefined;
  });

  const dispatchCheckpointRollback = Effect.fn("Orchestrator.dispatchCheckpointRollback")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "checkpoint.rollback" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["providerThreads", "checkpoints", "checkpointScopes", "runs", "providerTurns", "attempts"],
        { turnItemTypes: [], messageRoles: ["user"] },
      );
      if (projection.thread.deletedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is deleted.`,
        });
      }
      if (projection.thread.archivedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is archived.`,
        });
      }
      // A rewind would change the checkout and history a move is packing or already sent.
      const move = projection.thread.handoff;
      if (move?.state === "departing" || move?.state === "departed") {
        return yield* new OrchestratorThreadMovedError({
          commandId: command.commandId,
          threadId: command.threadId,
          label: move.label,
          state: move.state,
        });
      }
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      );
      if (providerThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "No active provider thread exists for rollback.",
        });
      }
      if (providerThread.providerSessionId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider thread ${providerThread.id} has no provider session.`,
        });
      }

      const modelSelection = projection.thread.modelSelection;
      const capabilities = yield* providerAdapters.get(modelSelection.instanceId).pipe(
        Effect.flatMap((adapter) => adapter.getCapabilities()),
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: modelSelection.instanceId,
              cause,
            }),
        ),
      );
      yield* mapDispatchError(command)(
        commandPolicy.ensureRollback({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
        }),
      );

      const targetCheckpoint = projection.checkpoints.find(
        (candidate) => candidate.id === command.checkpointId,
      );
      if (targetCheckpoint === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} was not found.`,
        });
      }
      const intermediateBaseline = isIntermediateCheckpointBaseline(targetCheckpoint);
      const targetOrdinal = targetCheckpoint.appRunOrdinal ?? targetCheckpoint.ordinalWithinScope;
      if (intermediateBaseline) {
        if (command.restoreFiles !== false) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "The preceding run has no file checkpoint. Rewind the conversation and keep file changes.",
          });
        }
        const { rewindHandoff } = yield* mapDispatchError(command)(
          projectionStore.getCheckpointRollbackContext(command.threadId, {
            providerThreadId: providerThread.id,
            scopeId: command.scopeId,
            checkpointId: command.checkpointId,
          }),
        );
        if (rewindHandoff?.delivery?.status !== "inline") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The provider conversation cannot be restored to the start of this handoff.",
          });
        }
      }
      const worktreePath = projection.thread.worktreePath;
      const taskFolder =
        command.restoreFiles === false || worktreePath === null
          ? null
          : yield* taskFolderStore.findContaining(worktreePath).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
      // A task folder's linked project folder has no snapshot; its repositories can still restore.
      const restoresRepositories =
        taskFolder !== null &&
        !taskFolder.projectIsWorktree &&
        projection.checkpointScopes.some(
          (scope) =>
            typeof scope.repositoryPath === "string" &&
            repositoryRewindCheckpoint(
              projection.checkpoints.filter((candidate) => candidate.scopeId === scope.id),
              targetOrdinal,
            ) !== null,
        );
      // Missing or failed snapshots otherwise support conversation rewind only.
      if (
        targetCheckpoint.status !== "ready" &&
        !(targetCheckpoint.status === "error" && command.restoreFiles === false) &&
        !(
          targetCheckpoint.status === "missing" &&
          (command.restoreFiles === false || restoresRepositories)
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} is ${targetCheckpoint.status} and cannot be restored.`,
        });
      }
      const targetScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === targetCheckpoint.scopeId,
      );
      if (targetScope === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint scope ${targetCheckpoint.scopeId} was not found.`,
        });
      }
      if (targetScope.id !== command.scopeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} belongs to scope ${targetScope.id}, not ${command.scopeId}.`,
        });
      }
      // A repository's checkpoints follow the thread's; they are not a place to rewind to.
      if (typeof targetScope.repositoryPath === "string") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} belongs to a tracked repository; roll back to the thread's own checkpoint instead.`,
        });
      }
      if (command.restoreFiles !== false) {
        const isolated = yield* isCheckpointRestoreIsolated(
          projection.thread,
          targetScope,
          taskFolder,
          {
            projects,
            path,
            fileSystem,
            projections: projectionStore,
          },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause,
              }),
          ),
        );
        if (!isolated)
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: SHARED_WORKSPACE_RESTORE_MESSAGE,
          });
      }

      if (!intermediateBaseline && targetOrdinal > 0) {
        const targetRun = projection.runs.find((run) => run.ordinal === targetOrdinal);
        const targetProviderTurn =
          targetRun === undefined ? undefined : providerTurnForRun(projection, targetRun);
        if (
          targetRun === undefined ||
          targetRun.status === "rolled_back" ||
          targetProviderTurn === undefined
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Cannot roll back to checkpoint ${targetCheckpoint.id}: its provider turn is unavailable.`,
          });
        }
        if (targetProviderTurn.providerThreadId !== providerThread.id) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Cannot roll back provider thread ${providerThread.id} to checkpoint ${targetCheckpoint.id}: target provider turn ${targetProviderTurn.id} belongs to provider thread ${targetProviderTurn.providerThreadId}.`,
          });
        }
      }

      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          rollbackRequestId: command.commandId,
          rollbackFailure: null,
          rollbackUnrestored: null,
          updatedAt: now,
        },
      });
      yield* emit(
        events,
        command,
      )({
        type: "checkpoint.rollback-requested",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          scopeId: targetScope.id,
          checkpointId: targetCheckpoint.id,
          requestedAt: now,
        },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-thread.rollback:${providerThread.id}:${targetCheckpoint.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-thread.rollback",
            ...(command.restoreFiles === undefined ? {} : { restoreFiles: command.restoreFiles }),
            providerThreadId: providerThread.id,
            checkpointId: targetCheckpoint.id,
            scopeId: targetScope.id,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  const dispatchCheckpointRollbackFail = Effect.fn("Orchestrator.dispatchCheckpointRollbackFail")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "checkpoint.rollback.fail" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(mapDispatchError(command));
      if (thread.deletedAt !== null) return;
      if (thread.rollbackRequestId !== command.requestId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Rollback ${command.requestId} is no longer the thread's current rollback.`,
        });
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...thread,
          rollbackFailure: { requestId: command.requestId, message: command.message },
          updatedAt: now,
        },
      });
    },
  );

  /**
   * Thread lineage and fork origin are immutable, so this
   * is safe to read without holding either thread's dispatch lock.
   */
  const appOwnedSubagentParentThreadId = Effect.fn("Orchestrator.appOwnedSubagentParentThreadId")(
    function* (childThreadId: ThreadId) {
      const childThread = yield* projectionStore.getThread(childThreadId);
      const lineage = childThread.lineage;
      return lineage.relationshipToParent === "subagent" &&
        lineage.parentThreadId !== null &&
        childThread.forkedFrom?.type === "node"
        ? lineage.parentThreadId
        : undefined;
    },
  );

  const getRestartContinuation = (run: OrchestrationV2Run) =>
    effectOutbox.get(`effect:restart-continuation:${run.id}`);

  const getCrashContinuation = (run: OrchestrationV2Run) =>
    effectOutbox.get(`effect:crash-continuation:${run.id}`);

  const isPendingRestartContinuation = (effect: EffectOutbox.OrchestrationEffectV2) =>
    effect.status === "pending" || effect.status === "running";

  const awaitsRestartContinuation = (run: OrchestrationV2Run) =>
    Effect.all([getRestartContinuation(run), getCrashContinuation(run)]).pipe(
      Effect.map(
        ([restartEffect, crashEffect]) =>
          Option.exists(restartEffect, isPendingRestartContinuation) ||
          Option.exists(crashEffect, isPendingRestartContinuation),
      ),
    );

  const restartBlocksAutoSettlement = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const [restartEffect, crashEffect] = yield* Effect.all([
      getRestartContinuation(run),
      getCrashContinuation(run),
    ]);
    if (Option.isSome(restartEffect) || Option.isSome(crashEffect)) {
      return (
        Option.exists(restartEffect, isPendingRestartContinuation) ||
        Option.exists(crashEffect, isPendingRestartContinuation)
      );
    }
    // A failed start and its retry are committed separately. Give the failure reaction
    // the same grace as queued work, without keeping an abandoned failure open forever.
    return (
      run.status === "failed" &&
      run.restartContinuationOfRunId !== undefined &&
      run.completedAt !== null &&
      Math.abs(
        DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(run.completedAt),
      ) < QUEUED_TURN_START_GRACE_MS &&
      !(yield* projectionStore.hasRunInterruptRequest(run.threadId, run.id)) &&
      (yield* readContinuationStartRetry(run.threadId, run.id)) !== undefined
    );
  });

  const childAwaitsFollowUp = (
    child: Pick<DelegatedChildControls, "turnItems">,
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
  ) => {
    // A background task can settle before the terminal reaction has queued an unread steer.
    // The same snapshot must show either the pending steer or its follow-up run.
    if (child.turnItems.some((item) => item.runId === resultRun.id && isUnreadSteer(item))) {
      return Effect.succeed(true);
    }
    return Effect.forEach(
      runs.filter(
        (run) =>
          run.id !== settledContinuationOf &&
          (run.id === resultRun.id || runRanAfter(run, resultRun)),
      ),
      awaitsRestartContinuation,
    ).pipe(Effect.map((pending) => pending.includes(true)));
  };

  const planDelegatedCompletionDelivery = Effect.fn(
    "orchestrationV2.planDelegatedCompletionDelivery",
  )(function* (input: {
    readonly parentProjection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "messages" | "runs" | "subagents"
    >;
    readonly parentRun: OrchestrationV2Run | undefined;
    readonly task: OrchestrationV2Subagent;
    readonly updatedTask: OrchestrationV2Subagent;
    readonly now: DateTime.Utc;
  }) {
    const taskDelivery = input.updatedTask.completionDelivery;
    if (
      taskDelivery?.state === "acknowledged" ||
      taskDelivery?.state === "delivered" ||
      taskDelivery?.state === "disposed"
    ) {
      return {
        task: input.updatedTask,
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    const cohort = input.parentRun?.delegatedCompletion;
    if (
      input.parentRun === undefined ||
      input.parentProjection.thread.archivedAt !== null ||
      input.parentProjection.thread.deletedAt !== null ||
      (cohort !== undefined && cohort.disposition !== "open")
    ) {
      return {
        task: {
          ...input.updatedTask,
          completionDelivery: {
            state: "disposed" as const,
            observedByRunId: null,
          },
        },
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    // settled_only relies on a blocking wait that ends with the spawning turn; later results need another delivery path.
    if (
      (input.task.completionWake ?? "settled_only") === "settled_only" &&
      hasLiveRun({ runs: [input.parentRun] })
    ) {
      return {
        task: input.updatedTask,
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }

    const delivery = cohort?.delivery ?? null;
    const deliveryRun = completionDeliveryRun(input.parentProjection, delivery);
    if (delivery !== null) {
      if (deliveryRun?.status === "queued" && deliveryRun.userMessageId === delivery.messageId) {
        const taskIds = Array.from(new Set([...delivery.taskIds, input.task.id]));
        const message = completionDeliveryMessage(input.parentProjection, delivery);
        const nextCohort = {
          ...cohort!,
          delivery: {
            ...delivery,
            taskIds,
          },
        };
        return {
          task: {
            ...input.updatedTask,
            completionDelivery: {
              state: "claimed" as const,
              observedByRunId: null,
            },
          },
          parentRun: {
            ...input.parentRun,
            delegatedCompletion: nextCohort,
          },
          message:
            message === undefined
              ? undefined
              : {
                  ...message,
                  text: delegatedCompletionWakeDetail(
                    taskIds,
                    input.parentProjection.subagents.map((task) =>
                      task.id === input.updatedTask.id ? input.updatedTask : task,
                    ),
                  ),
                  delegatedCompletion: {
                    parentRunId: input.parentRun.id,
                    generation: delivery.generation,
                    taskIds,
                  },
                  updatedAt: input.now,
                },
          offer: false,
        };
      }
      if (deliveryRun !== undefined) {
        // The terminal-run listener reserves successor wakes; keep racing siblings pending to avoid competing deliveries.
        return {
          task: {
            ...input.updatedTask,
            completionDelivery: {
              state: "pending" as const,
              observedByRunId: null,
            },
          },
          parentRun: undefined,
          message: undefined,
          offer: false,
        };
      }
      const taskIds = Array.from(new Set([...delivery.taskIds, input.task.id]));
      const nextCohort = {
        ...cohort!,
        delivery: {
          ...delivery,
          taskIds,
        },
      };
      return {
        task: {
          ...input.updatedTask,
          completionDelivery: {
            state: "claimed" as const,
            observedByRunId: null,
          },
        },
        parentRun: {
          ...input.parentRun,
          delegatedCompletion: nextCohort,
        },
        message: undefined,
        offer: true,
      };
    }

    const generation = cohort?.nextGeneration ?? 1;
    const messageId = yield* mapDelegatedCompletionError(
      idAllocator.allocate.message({
        threadId: input.parentRun.threadId,
        ordinal:
          (yield* mapDelegatedCompletionError(
            projectionStore.getMessageCount(input.parentRun.threadId),
          )) + 1,
      }),
    );
    const nextCohort = {
      ...cohort,
      disposition: "open" as const,
      nextGeneration: generation + 1,
      delivery: {
        generation,
        messageId,
        taskIds: [input.task.id],
      },
    };
    return {
      task: {
        ...input.updatedTask,
        completionDelivery: {
          state: "claimed" as const,
          observedByRunId: null,
        },
      },
      parentRun: {
        ...input.parentRun,
        delegatedCompletion: nextCohort,
      },
      message: undefined,
      offer: true,
    };
  });

  // A finished delegate otherwise keeps its provider process until the idle timeout. Callers hold
  // the parent lock; the child lock orders this after any follow-up that started a run meanwhile.
  const releaseFinishedDelegateSessions = Effect.fn("Orchestrator.releaseFinishedDelegateSessions")(
    function* (childThreadId: ThreadId, resultRunId: RunId, taskId: NodeId) {
      yield* threadDispatch.withLock(
        childThreadId,
        Effect.gen(function* () {
          const { controls: child, progress } = yield* readDelegatedChildControls(
            childThreadId,
            [taskId],
            [resultRunId],
          );
          // Unawaited background tasks still allow a result but die with the process; the idle
          // timer keeps their process pinned.
          if (
            progress.state !== "result_available" ||
            child.providerThreads.some((thread) => (thread.pendingBackgroundTasks ?? []).length > 0)
          )
            return;
          const { providerSessions } = yield* projectionStore.getThreadRecords(childThreadId, [
            "providerSessions",
          ]);
          for (const session of providerSessions) {
            // Shared processes unload their threads themselves; only a per-thread process lingers.
            if (
              session.status === "stopped" ||
              session.status === "error" ||
              session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
            )
              continue;
            // A native subagent that Claude resumed for its own finished background task is in
            // no roster; closing now kills it mid-turn. The idle timer releases the process later.
            if (yield* sessionHasBackgroundWork(session, child.providerThreads)) continue;
            // A follow-up needs this process for its fork or installed summary. Idle expiry still applies.
            if (
              yield* backgroundCompactions.forFollowUp(
                session.id,
                child.thread.activeProviderThreadId,
              )
            )
              continue;
            yield* dispatchWithReceiptEffect({
              type: "provider-session.detach",
              commandId: CommandId.make(
                `command:system:delegated-task-release:${resultRunId}:${session.id}`,
              ),
              threadId: childThreadId,
              providerSessionId: session.id,
              reason: "Delegated task finished.",
            });
          }
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to release a finished delegate's provider session", { cause }),
    ),
  );

  const readAllDelegatedChildControls = (childThreadId: ThreadId) =>
    projectionStore.getThreadRecords(
      childThreadId,
      ["runs", "messages", "subagents", "providerThreads", "turnItems"],
      {
        messageRoles: ["user"],
        delegatedTaskMessagesOnly: true,
        turnItemTypes: ["user_message"],
        turnItemStatuses: ["pending"],
      },
    );

  const readDelegatedChildControls = Effect.fn("Orchestrator.readDelegatedChildControls")(
    function* (
      childThreadId: ThreadId,
      taskIds: ReadonlyArray<NodeId>,
      // Runs whose task outcome no capture can change, such as a cancelled task's.
      settledRunIds: ReadonlyArray<RunId>,
      options?: Parameters<typeof delegatedTaskProgress>[1],
    ) {
      // Progress tells a held wake from a held message the user wrote by the run's message.
      const withHeldMessages = Effect.fn("Orchestrator.readHeldRunMessages")(function* <
        A extends Omit<DelegatedChildControls, "runsFloor">,
      >(read: A) {
        const heldRunIds = read.runs.flatMap((run) =>
          run.status === "queued" && run.queueHeld === true ? [run.id] : [],
        );
        if (heldRunIds.length === 0) return read;
        const { messages } = yield* projectionStore.getThreadRecords(childThreadId, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: heldRunIds,
        });
        return { ...read, messages: [...read.messages, ...messages] };
      });
      // A child's run awaiting its turn-end capture is still working: the capture can turn a
      // Stop into its outcome, requeue an unread steer, and owns the workspace until it lands.
      const controls: DelegatedChildControls = yield* holdRunAwaitingCapture(
        yield* withHeldMessages(
          yield* projectionStore.getDelegatedChildControls(childThreadId, {
            taskIds,
            windowSize: DELEGATED_CHILD_RUN_WINDOW,
          }),
        ),
        settledRunIds,
      );
      const progress = delegatedTaskProgress(controls, options);
      // The latest result may have ended before the runs read above; then read them all.
      if (
        controls.runsFloor !== undefined &&
        (progress.resultRun === undefined || !ranSince(progress.resultRun, controls.runsFloor))
      ) {
        const all = yield* holdRunAwaitingCapture(
          yield* withHeldMessages(yield* readAllDelegatedChildControls(childThreadId)),
          settledRunIds,
        );
        return { controls: all, progress: delegatedTaskProgress(all, options) };
      }
      return { controls, progress };
    },
  );

  /**
   * Callers must hold the parent thread's dispatch lock: wake-policy updates the same
   * subagent row with full-row payloads, so unserialized writers clobber policy or terminal status.
   */
  const finalizeAppOwnedSubagentTask = Effect.fn("Orchestrator.finalizeAppOwnedSubagentTask")(
    function* (
      childControls: DelegatedChildControls,
      options: {
        readonly settledContinuationOf?: RunId;
        readonly syncRunId?: RunId;
        readonly task: OrchestrationV2Subagent;
        readonly resultRun?: OrchestrationV2Run;
      },
    ) {
      const childThreadId = childControls.thread.id;
      const forkedFrom = childControls.thread.forkedFrom;
      if (
        childControls.thread.lineage.relationshipToParent !== "subagent" ||
        childControls.thread.lineage.parentThreadId === null ||
        forkedFrom?.type !== "node"
      ) {
        return;
      }
      const taskRuns = delegatedTaskRuns(childControls, options.task.id);
      const childRun =
        taskRuns.length === 0
          ? options.task.id === forkedFrom.nodeId
            ? options.resultRun
            : undefined
          : delegatedTaskResultRun(taskRuns);
      if (childRun === undefined) return;
      let outcome = runOutcome(childRun);
      let terminalStatus = delegatedTaskTerminalStatus(outcome);
      if (terminalStatus === null) {
        if (childRun.delegatedTaskId === undefined || childRun.id !== options.syncRunId) return;
        const task = options.task;
        const status: OrchestrationV2Subagent["status"] =
          childRun.status === "queued"
            ? childRun.queueHeld === true
              ? "idle"
              : "pending"
            : childRun.status === "waiting"
              ? "waiting"
              : "running";
        if (task.result !== null || task.status === status) return;
        const parent = yield* projectionStore.getThreadRecords(
          childControls.thread.lineage.parentThreadId,
          ["nodes", "turnItems"],
          { nodeIds: [task.id], turnItemNodeIds: [task.id], turnItemTypes: ["subagent"] },
        );
        const now = yield* DateTime.now;
        const scope = {
          threadId: parent.thread.id,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
        };
        const node = parent.nodes.find((row) => row.id === task.id);
        const item = parent.turnItems.find(
          (row) => row.type === "subagent" && row.subagentId === task.id,
        );
        yield* writeSystemEvents([
          {
            ...scope,
            type: "subagent.updated",
            payload: { ...task, status, completedAt: null, updatedAt: now },
          },
          ...(node === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "node.updated" as const,
                  payload: { ...node, status, completedAt: null },
                },
              ]),
          ...(item === undefined
            ? []
            : [
                {
                  ...scope,
                  type: "turn-item.updated" as const,
                  payload: { ...item, status, completedAt: null, updatedAt: now },
                },
              ]),
        ]);
        return;
      }
      // A follow-up ends with the work it awaits, as the original task does. A cancelled task
      // does not wait for the background work its cancel is stopping.
      if (
        delegatedTaskAwaitsWork(
          taskRuns,
          options.task.cancelledRunId === undefined
            ? childControls
            : { subagents: childControls.subagents, providerThreads: [] },
        )
      )
        return;
      if (
        yield* childAwaitsFollowUp(
          childControls,
          taskRuns.length === 0 ? childControls.runs : taskRuns,
          childRun,
          options?.settledContinuationOf,
        )
      ) {
        return;
      }

      // Hold a delegated child's failure notice when pool auto-failover can take over immediately
      // on another eligible account (supports multi-hop across 3+ accounts + non-quota failures).
      if (
        terminalStatus === "failed" &&
        Option.isSome(poolRouterOption) &&
        childControls.thread.accountRouting?.mode === "auto" &&
        options.task.cancelledRunId === undefined &&
        !childControls.providerThreads.some((providerThread) =>
          backgroundWorkHoldsCompletion(providerThread.pendingBackgroundTasks ?? []),
        )
      ) {
        const failureRecords = yield* projectionStore.getThreadRecords(
          childThreadId,
          ["turnItems", "runtimeRequests"],
          {
            turnItemRunIds: [childRun.id],
            runtimeRequestStatuses: ["pending"],
          },
        );
        const failure = latestRootProviderFailure(childRun, failureRecords.turnItems);
        const failureSignal = classifyPoolFailureSignal(failure);
        if (failureSignal !== null && failureRecords.runtimeRequests.length === 0) {
          const chain = walkFailoverChain(childRun, childControls.runs);
          const visitedInstanceIds = new Set(chain.map((r) => r.providerInstanceId));
          const hopsSoFar = Math.max(0, chain.length - 1);
          const activeRunsByInstance = yield* projectionStore
            .countActiveRunsByProviderInstance()
            .pipe(Effect.orElseSucceed(() => undefined));
          const target = yield* poolRouterOption.value.selectFailoverTarget({
            threadId: childThreadId,
            currentSelection: childControls.thread.modelSelection,
            accountRouting: childControls.thread.accountRouting,
            projectId: childControls.thread.projectId,
            limitKind: failure?.limitKind ?? "unknown",
            failureKind: failureSignal,
            visitedInstanceIds,
            hopsSoFar,
            activeRunsByInstance,
          });
          if (target !== null) {
            const latestTodo = failureRecords.turnItems.findLast(
              (item): item is Extract<typeof item, { readonly type: "todo_list" }> =>
                item.type === "todo_list",
            );
            const isVerificationRequired =
              failure?.code === "VALIDATION_REQUIRED" || failure?.verificationUrl !== undefined;
            const continuationText = target.sameAccountResume
              ? "Continue where you left off."
              : buildFailoverContinuationPrompt({
                  failedInstanceId: childControls.thread.modelSelection.instanceId,
                  reason:
                    failureSignal === "auth_broken"
                      ? isVerificationRequired
                        ? "account verification required"
                        : "authentication expired"
                      : failureSignal === "provider_5xx" || failureSignal === "spawn_crash"
                        ? "provider error"
                        : "usage limit reached",
                  failedRunItems: failureRecords.turnItems,
                  latestTodoList: latestTodo,
                  worktreePath: childControls.thread.worktreePath,
                });
            const failoverKey = `pool-failover:${childThreadId}:${childRun.id}`;
            // Callers already hold threadDispatch(parent). Lock only threadDispatch(child) directly
            // (bypassing messageIntake(child)) to preserve strict parent -> child lock order.
            const failoverOutcome = yield* threadDispatch
              .withLock(
                childThreadId,
                dispatchWithReceiptEffect({
                  type: "message.dispatch",
                  commandId: CommandId.make(failoverKey),
                  messageId: MessageId.make(failoverKey),
                  threadId: childThreadId,
                  modelSelection: target.targetModelSelection,
                  accountRouting: childControls.thread.accountRouting,
                  failoverContinuationOfRunId: childRun.id,
                  text: continuationText,
                  attachments: [],
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "agent",
                  creationSource: "server",
                }),
              )
              .pipe(
                Effect.flatMap((result) => {
                  const createdRunEvent = result.storedEvents.find(
                    (stored) => stored.event.type === "run.created",
                  );
                  const createdRunId =
                    createdRunEvent?.event.type === "run.created"
                      ? createdRunEvent.event.payload.id
                      : undefined;
                  const bindOrRelease =
                    createdRunId !== undefined
                      ? poolRouterOption.value.bindReservationToRun(
                          target.reservationId,
                          createdRunId,
                        )
                      : poolRouterOption.value.releaseReservation(target.reservationId);
                  return bindOrRelease.pipe(
                    Effect.as({
                      createdRun: createdRunId !== undefined,
                      replayed: result.replayed,
                    }),
                  );
                }),
                Effect.catchCause(() =>
                  poolRouterOption.value
                    .releaseReservation(target.reservationId)
                    .pipe(Effect.as({ createdRun: false, replayed: false })),
                ),
              );
            if (failoverOutcome.createdRun) {
              if (!failoverOutcome.replayed) {
                yield* poolRouterOption.value.recordFailoverHop({
                  threadId: childThreadId,
                  fromInstanceId: childControls.thread.modelSelection.instanceId,
                  toInstanceId: target.targetInstanceId,
                  fromZone: target.fromZone,
                  toZone: target.toZone,
                });
              }
              return;
            }
          }
        }
      }

      // A run queued behind the report can end the task without saying anything.
      const reportFrom = { ...childRun, status: outcome };
      let reportRuns = delegatedTaskReportRuns(childControls, reportFrom);
      if (!reportRunsRead(childControls, reportFrom, reportRuns)) {
        reportRuns = delegatedTaskReportRuns(
          yield* readAllDelegatedChildControls(childThreadId),
          reportFrom,
        );
      }
      const resultRunIds = [childRun.id, ...reportRuns.map((run) => run.id)];
      const childResult = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["messages", "turnItems", "providerTurns", "attempts"],
        {
          messageRoles: ["assistant"],
          messageRunIds: resultRunIds,
          turnItemRunIds: resultRunIds,
          turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES, "run_interrupt_request"],
          providerTurnAttemptIds: [childRun, ...reportRuns].flatMap(
            (run) => run.activeAttemptId ?? [],
          ),
          attemptIds: childRun.activeAttemptId === null ? [] : [childRun.activeAttemptId],
        },
      );
      // A steered run's attempt can point at a provider turn that another attempt started.
      const attemptTurnId = childResult.attempts[0]?.providerTurnId;
      const steeredTurns =
        attemptTurnId == null ||
        childResult.providerTurns.some((turn) => turn.runAttemptId === childRun.activeAttemptId)
          ? []
          : (yield* projectionStore.getThreadRecords(childThreadId, ["providerTurns"], {
              providerTurnIds: [attemptTurnId],
            })).providerTurns;
      const childProjection = {
        ...childControls,
        runs: reportRuns,
        messages: childResult.messages,
        turnItems: childResult.turnItems,
        providerTurns: [...childResult.providerTurns, ...steeredTurns],
        attempts: childResult.attempts,
      };
      const parentThreadId = childControls.thread.lineage.parentThreadId;
      // The task's node and turn item share its id.
      const parentTask = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["subagents", "nodes", "turnItems"],
        {
          subagentIds: [options.task.id],
          nodeIds: [options.task.id],
          turnItemNodeIds: [options.task.id],
          turnItemTypes: ["subagent"],
        },
      );
      const task = parentTask.subagents.find(
        (candidate) =>
          candidate.id === options.task.id &&
          candidate.origin === "app_owned" &&
          candidate.childThreadId === childThreadId,
      );
      if (task === undefined) {
        return;
      }
      // A cancelled task's completed run ends it interrupted, as does one whose provider turn its
      // parent's Stop interrupted to kill background work. Stop's marker on an idle run names no
      // provider turn and interrupted nothing.
      const cancelled = cancelCoversRun(childControls, task.cancelledRunId, childRun);
      const stopped =
        task.completionDelivery?.state === "disposed" &&
        childResult.turnItems.some(
          (item) =>
            item.runId === childRun.id &&
            item.type === "run_interrupt_request" &&
            item.providerTurnId !== null,
        );
      if ((cancelled || stopped) && terminalStatus === "completed")
        outcome = terminalStatus = "interrupted";
      // Every result the child sent is among its own transfers, far fewer than the parent's.
      const childTransfers = yield* projectionStore.getThreadRecords(childThreadId, [
        "contextTransfers",
      ]);
      const existingResultTransfer = childTransfers.contextTransfers.find(
        (transfer) =>
          transfer.type === "subagent_result" &&
          transfer.sourceThreadId === childThreadId &&
          transfer.targetThreadId === parentThreadId &&
          (transfer.sourcePoint.runId === childRun.id ||
            (options.task.id === forkedFrom.nodeId && transfer.sourcePoint.runId === undefined)),
      );
      // Overlapping follow-ups can settle from one merged wake run, so another task's result from
      // that run does not settle an open follow-up.
      if (
        existingResultTransfer !== undefined &&
        (task.id === forkedFrom.nodeId || task.completedAt !== null)
      ) {
        return;
      }

      const now = yield* DateTime.now;
      const result = subagentResultForRun(childProjection, { ...childRun, status: outcome });
      const { parentRun, ...parentProjection } = yield* readDelegatedCompletionPlanRecords(
        parentThreadId,
        task,
      );
      const parentNode = parentTask.nodes.find((candidate) => candidate.id === task.id);
      const parentTurnItem = parentTask.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
      );
      const updatedTask: OrchestrationV2Subagent = {
        ...task,
        providerThreadId: childRun.providerThreadId,
        status: terminalStatus,
        result: result.text,
        completedAt: now,
        updatedAt: now,
        // The cancelling parent gets no wake, and the task records the run it settled from.
        ...(cancelled
          ? {
              cancelledRunId: childRun.id,
              completionDelivery: { state: "disposed" as const, observedByRunId: null },
            }
          : {}),
      };
      const completionPlan = yield* planDelegatedCompletionDelivery({
        parentProjection,
        parentRun,
        task,
        updatedTask,
        now,
      });
      const resultTransferId = yield* idAllocator.allocate.contextTransfer({
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        type: "subagent_result",
      });
      const resultTransfer: OrchestrationV2ContextTransfer = {
        id: resultTransferId,
        type: "subagent_result",
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(childProjection, childRun),
          ...(result.turnItemId === null ? {} : { turnItemId: result.turnItemId }),
        },
        basePoint: null,
        sourceProviderInstanceId: childRun.providerInstanceId,
        targetProviderInstanceId:
          parentRun?.providerInstanceId ?? parentProjection.thread.providerInstanceId,
        targetRunId: parentRun?.id ?? null,
        status: "consumed",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };

      const completionEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> = [
        {
          type: "subagent.updated",
          threadId: parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          occurredAt: now,
          payload: completionPlan.task,
        },
        ...delegatedCompletionPlanEvents(
          parentThreadId,
          completionPlan,
          parentProjection.thread.providerInstanceId,
          now,
        ),
        ...(parentNode === undefined
          ? []
          : [
              {
                type: "node.updated" as const,
                threadId: parentThreadId,
                ...(parentNode.runId === null ? {} : { runId: parentNode.runId }),
                nodeId: parentNode.id,
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentNode,
                  status: terminalStatus,
                  providerThreadId: childRun.providerThreadId,
                  completedAt: now,
                },
              },
            ]),
        ...(parentTurnItem === undefined
          ? []
          : [
              {
                type: "turn-item.updated" as const,
                threadId: parentThreadId,
                ...(parentTurnItem.runId === null ? {} : { runId: parentTurnItem.runId }),
                ...(parentTurnItem.nodeId === null ? {} : { nodeId: parentTurnItem.nodeId }),
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentTurnItem,
                  status: terminalStatus,
                  result: result.text,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ]),
        {
          type: "context-transfer.created",
          threadId: parentThreadId,
          ...(parentRun === undefined ? {} : { runId: parentRun.id }),
          providerInstanceId: childRun.providerInstanceId,
          occurredAt: now,
          payload: resultTransfer,
        },
      ];
      yield* writeSystemEvents(completionEvents, [], { updateDelegatedCompletionOnly: true });
      yield* releaseFinishedDelegateSessions(childThreadId, childRun.id, task.id);

      if (completionPlan.offer && completionPlan.parentRun !== undefined) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, completionPlan.parentRun.id);
      }
    },
  );

  // A waiting run has ended its turn, so its task waits only on the work it left.
  const progressAfterTurn = (child: Parameters<typeof delegatedTaskProgress>[0]) =>
    delegatedTaskProgress({
      ...child,
      runs: child.runs.map((run) =>
        run.status === "waiting" ? { ...run, status: "completed" as const } : run,
      ),
    });

  const finalizeAppOwnedSubagent = Effect.fn("Orchestrator.finalizeAppOwnedSubagent")(function* (
    childThreadId: ThreadId,
    options?: { readonly settledContinuationOf?: RunId; readonly syncRunId?: RunId },
  ) {
    const child = yield* projectionStore.getThreadRecords(childThreadId, ["contextTransfers"]);
    const parentThreadId = child.thread.lineage.parentThreadId;
    const forkedFrom = child.thread.forkedFrom;
    if (
      child.thread.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      forkedFrom?.type !== "node"
    )
      return;
    // Each task of this child names it, so the parent's other tasks stay unread.
    const parent = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
      subagentChildThreadIds: [childThreadId],
    });
    const resultSent = child.contextTransfers.some(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === childThreadId &&
        transfer.targetThreadId === parentThreadId,
    );
    const openTasks = parent.subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        task.childThreadId === childThreadId &&
        !(task.result !== null && resultSent),
    );
    const { controls: childControls, progress } = yield* readDelegatedChildControls(
      childThreadId,
      openTasks.map((task) => task.id),
      openTasks.flatMap((task) => task.cancelledRunId ?? []),
      {
        unsettled: openTasks.some(
          (task) => task.id === forkedFrom.nodeId && task.cancelledRunId === undefined,
        ),
      },
    );
    const cancelAwaitsWork = progress.state === "working" && !progress.onlyAwaitsUserRun;
    for (const task of openTasks) {
      // A cancelled task does not wait for the work its cancel is stopping.
      const cancelled = task.cancelledRunId !== undefined;
      if (
        task.id === forkedFrom.nodeId &&
        (cancelled ? cancelAwaitsWork : progress.state !== "result_available")
      )
        continue;
      yield* finalizeAppOwnedSubagentTask(childControls, {
        ...options,
        task,
        ...(progress.resultRun === undefined ? {} : { resultRun: progress.resultRun }),
      });
    }

    // Only the run a cancelled task settled from ends with it. The row read above has no
    // such run yet when this call settled the task, from the same result run.
    const { resultRun } = progress;
    const resultTaskId = resultRun?.delegatedTaskId ?? forkedFrom.nodeId;
    const resultTask = parent.subagents.find((task) => task.id === resultTaskId);
    const taskCancelled =
      resultRun !== undefined &&
      cancelCoversRun(childControls, resultTask?.cancelledRunId, resultRun);
    if (
      resultRun === undefined ||
      (taskCancelled ? cancelAwaitsWork : progress.state !== "result_available")
    )
      return;
    const status = delegatedTaskTerminalStatus(runOutcome(resultRun));
    if (status !== "interrupted" && status !== "cancelled" && !taskCancelled) return;
    if (
      yield* childAwaitsFollowUp(
        childControls,
        childControls.runs,
        resultRun,
        options?.settledContinuationOf,
      )
    )
      return;
    // Callers hold the parent lock; dismiss takes the child lock, as follow-up intake does.
    const { runtimeRequests } = yield* projectionStore.getThreadRecords(
      childThreadId,
      ["runtimeRequests"],
      { runtimeRequestStatuses: ["pending"] },
    );
    const pendingQuestions = runtimeRequests.filter(
      (request) =>
        request.status === "pending" &&
        request.kind === "user_input" &&
        request.responseCapability.type === "message",
    );
    if (pendingQuestions.length === 0) return;
    const { nodes } = yield* projectionStore.getThreadRecords(childThreadId, ["nodes"], {
      nodeIds: pendingQuestions.map((request) => request.nodeId),
    });
    const resultRunIds = new Set<RunId>();
    let run: OrchestrationV2Run | undefined = resultRun;
    while (run !== undefined && !resultRunIds.has(run.id)) {
      resultRunIds.add(run.id);
      const previousRunId: RunId | undefined = run.restartContinuationOfRunId;
      run =
        previousRunId === undefined
          ? undefined
          : (childControls.runs.find((candidate) => candidate.id === previousRunId) ??
            (yield* projectionStore.getRun(childThreadId, previousRunId)));
    }
    for (const request of pendingQuestions) {
      if (
        nodes.some(
          (node) =>
            node.id === request.nodeId && node.runId !== null && resultRunIds.has(node.runId),
        )
      ) {
        yield* dispatchWithReceipt({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make(`command:system:delegated-task-question:${request.id}`),
          threadId: childThreadId,
          requestId: request.id,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to dismiss task question", {
              requestId: request.id,
              cause,
            }),
          ),
        );
      }
    }
  });

  /** Writes settled task states and, when no wake is outstanding, reserves one for tasks still pending. */
  const settleDelegatedCompletionTasks = Effect.fn("Orchestrator.settleDelegatedCompletionTasks")(
    function* (input: {
      readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">;
      readonly parentRun: OrchestrationV2Run;
      readonly cohort: NonNullable<OrchestrationV2Run["delegatedCompletion"]>;
      readonly nextTaskStates: ReadonlyMap<
        OrchestrationV2Subagent["id"],
        OrchestrationV2Subagent["completionDelivery"]
      >;
      readonly now: DateTime.Utc;
      readonly leadingEvents?: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>;
      readonly reopenedFromRunId?: RunId;
    }) {
      const { projection, parentRun, cohort, now } = input;
      const threadId = projection.thread.id;
      const nextTaskStates = new Map(input.nextTaskStates);
      const parentIsLive = hasLiveRun({ runs: [parentRun] });
      const pendingTaskIds = projection.subagents
        .filter(
          (task) =>
            task.origin === "app_owned" &&
            task.runId === parentRun.id &&
            isTerminalDelegatedTaskStatus(task.status) &&
            (!parentIsLive || task.completionWake === "always") &&
            (task.completionDelivery?.state === "pending" ||
              nextTaskStates.get(task.id)?.state === "pending"),
        )
        .map((task) => task.id);
      const canReserveFollowUp =
        cohort.delivery == null &&
        cohort.disposition === "open" &&
        projection.thread.archivedAt === null &&
        projection.thread.deletedAt === null &&
        pendingTaskIds.length > 0;
      const pendingReopenedFromRunId = input.reopenedFromRunId ?? cohort.reopenedFromRunId;
      const nextDelivery = canReserveFollowUp
        ? {
            generation: cohort.nextGeneration,
            messageId: yield* mapDelegatedCompletionError(
              idAllocator.allocate.message({
                threadId,
                ordinal:
                  (yield* mapDelegatedCompletionError(
                    projectionStore.getMessageCount(projection.thread.id),
                  )) + 1,
              }),
            ),
            taskIds: pendingTaskIds,
            ...(pendingReopenedFromRunId === undefined
              ? {}
              : { reopenedFromRunId: pendingReopenedFromRunId }),
          }
        : null;
      if (nextDelivery !== null) {
        for (const taskId of pendingTaskIds) {
          nextTaskStates.set(taskId, {
            state: "claimed",
            observedByRunId: null,
          });
        }
      }
      const { reopenedFromRunId: _consumedReopenedFromRunId, ...cohortBase } = cohort;
      const keepPendingReopenedFromRunId =
        nextDelivery === null &&
        cohort.disposition === "open" &&
        pendingTaskIds.length > 0 &&
        pendingReopenedFromRunId !== undefined;
      const updatedParentRun: OrchestrationV2Run = {
        ...parentRun,
        delegatedCompletion: {
          ...cohortBase,
          ...(keepPendingReopenedFromRunId ? { reopenedFromRunId: pendingReopenedFromRunId } : {}),
          nextGeneration: nextDelivery === null ? cohort.nextGeneration : cohort.nextGeneration + 1,
          delivery: nextDelivery ?? cohort.delivery,
        },
      };
      const taskEvents = projection.subagents.flatMap((task) => {
        const completionDelivery = nextTaskStates.get(task.id);
        if (completionDelivery === undefined) {
          return [];
        }
        return [
          {
            type: "subagent.updated" as const,
            threadId,
            ...(task.runId === null ? {} : { runId: task.runId }),
            nodeId: task.id,
            driver: task.driver,
            providerInstanceId: task.providerInstanceId,
            occurredAt: now,
            payload: {
              ...task,
              completionDelivery,
              updatedAt: now,
            },
          },
        ];
      });
      yield* writeSystemEvents(
        [
          ...(input.leadingEvents ?? []),
          ...taskEvents,
          {
            type: "run.updated",
            threadId,
            runId: updatedParentRun.id,
            ...(updatedParentRun.rootNodeId === null
              ? {}
              : { nodeId: updatedParentRun.rootNodeId }),
            providerInstanceId: updatedParentRun.providerInstanceId,
            occurredAt: now,
            payload: updatedParentRun,
          },
        ],
        [],
        { updateDelegatedCompletionOnly: true },
      );
      if (nextDelivery !== null) {
        yield* offerDelegatedCompletionDelivery(threadId, parentRun.id);
      }
    },
  );

  const finalizeDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.finalizeDelegatedCompletionDelivery",
  )(function* (threadId: ThreadId, runId: RunId) {
    // Ordinary turns do not own a delegated delivery. Read just their input
    // before loading the cohort state needed to settle an actual delivery.
    const message = yield* projectionStore.getRunMessage(threadId, runId);
    if (message?.delegatedCompletion === undefined) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "subagents"],
      {
        runIds: [runId, message.delegatedCompletion.parentRunId],
        messageIds: [message.id],
        subagentRunIds: [message.delegatedCompletion.parentRunId],
      },
    );
    const deliveryRun = projection.runs.find((candidate) => candidate.id === runId);
    const deliveryMessage =
      deliveryRun === undefined
        ? undefined
        : projection.messages.find((candidate) => candidate.id === deliveryRun.userMessageId);
    const messageOwnership = deliveryMessage?.delegatedCompletion;
    if (deliveryRun === undefined || messageOwnership === undefined) {
      return;
    }
    const parentRun = projection.runs.find(
      (candidate) => candidate.id === messageOwnership.parentRunId,
    );
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined ||
      delivery.messageId !== deliveryRun.userMessageId ||
      delivery.generation !== messageOwnership.generation
    ) {
      return;
    }

    const now = yield* DateTime.now;
    const nextTaskStates = new Map<
      OrchestrationV2Subagent["id"],
      OrchestrationV2Subagent["completionDelivery"]
    >();
    for (const task of projection.subagents) {
      if (
        task.origin !== "app_owned" ||
        task.runId !== parentRun.id ||
        !delivery.taskIds.includes(task.id) ||
        task.completionDelivery?.state !== "claimed"
      ) {
        continue;
      }
      nextTaskStates.set(task.id, {
        state: deliveryRun.status === "cancelled" ? "pending" : "delivered",
        observedByRunId: null,
      });
    }
    yield* settleDelegatedCompletionTasks({
      projection,
      parentRun,
      cohort: { ...cohort, delivery: null },
      nextTaskStates,
      now,
    });
  });

  /**
   * A provider can queue a steered wake and drop it unread after its tasks were accepted
   * (Claude when its process exits). Those tasks go back to pending so another wake delivers them.
   * Stop drops queued wakes on purpose and starts nothing new, as for unread user steers.
   */
  const reopenUnreadDelegatedSteers = Effect.fn("Orchestrator.reopenUnreadDelegatedSteers")(
    function* (threadId: ThreadId, runId: RunId) {
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId],
        messageRoles: ["user"],
      });
      const delegated = messages.filter(
        (message) => message.delegatedCompletion !== undefined && message.role === "user",
      );
      if (delegated.length === 0) return;
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["notification"],
        turnItemStatuses: ["pending", "cancelled"],
        turnItemRunIds: [runId],
      });
      const unread = delegated.flatMap((message) => {
        const itemId = idAllocator.derive.userTurnItem({ messageId: message.id });
        const item = turnItems.find((candidate) => candidate.id === itemId);
        const ownership = message.delegatedCompletion;
        return item === undefined || ownership === undefined ? [] : [{ message, item, ownership }];
      });
      if (unread.length === 0) return;
      const stopped = yield* projectionStore.hasRunInterruptRequest(threadId, runId);
      for (const parentRunId of new Set(unread.map(({ ownership }) => ownership.parentRunId))) {
        const projection = yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "subagents"],
          { runIds: [parentRunId, runId], subagentRunIds: [parentRunId] },
        );
        const parentRun = projection.runs.find((run) => run.id === parentRunId);
        const hostRun = projection.runs.find((run) => run.id === runId);
        const cohort = parentRun?.delegatedCompletion;
        if (parentRun === undefined || cohort === undefined || cohort.disposition !== "open") {
          continue;
        }
        const ofParent = unread.filter(({ ownership }) => ownership.parentRunId === parentRunId);
        const currentDeliverySteer = ofParent.find(
          ({ message }) => cohort.delivery?.messageId === message.id,
        );
        const emptiedCurrentDelivery =
          currentDeliverySteer !== undefined &&
          cohort.delivery !== null &&
          cohort.delivery.taskIds.length === 0;
        if (stopped) {
          // Release an emptied or cancelled unaccepted delivery dropped by Stop so cohort.delivery
          // neither stays wedged nor gets re-offered later; pending wakes wait for requeueUnreadSteers.
          if (
            currentDeliverySteer !== undefined &&
            cohort.delivery !== null &&
            (emptiedCurrentDelivery || currentDeliverySteer.item.status === "cancelled")
          ) {
            const now = yield* DateTime.now;
            const deliveryTaskIds = new Set(cohort.delivery.taskIds);
            const taskEvents = projection.subagents.flatMap((task) =>
              task.origin === "app_owned" &&
              task.runId === parentRun.id &&
              deliveryTaskIds.has(task.id) &&
              task.completionDelivery?.state === "claimed"
                ? [
                    {
                      type: "subagent.updated" as const,
                      threadId,
                      runId: parentRun.id,
                      nodeId: task.id,
                      driver: task.driver,
                      providerInstanceId: task.providerInstanceId,
                      occurredAt: now,
                      payload: {
                        ...task,
                        completionDelivery: { state: "disposed" as const, observedByRunId: null },
                        updatedAt: now,
                      },
                    },
                  ]
                : [],
            );
            yield* writeSystemEvents(
              [
                ...taskEvents,
                {
                  type: "run.updated",
                  threadId,
                  runId: parentRun.id,
                  ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
                  providerInstanceId: parentRun.providerInstanceId,
                  occurredAt: now,
                  payload: { ...parentRun, delegatedCompletion: { ...cohort, delivery: null } },
                },
              ],
              [],
              { updateDelegatedCompletionOnly: true },
            );
          }
          continue;
        }
        // Cancelled unaccepted wakes with remaining tasks are skipped by requeueUnreadSteers, so
        // re-offer them here; pending unaccepted wakes stay with requeueUnreadSteers to preserve
        // queue order and holds. Emptied deliveries are released below before reserving a follow-up.
        if (
          currentDeliverySteer !== undefined &&
          !emptiedCurrentDelivery &&
          currentDeliverySteer.item.status === "cancelled"
        ) {
          yield* offerDelegatedCompletionDelivery(threadId, parentRunId);
        }
        const accepted = ofParent.filter(
          ({ message }) => cohort.delivery?.messageId !== message.id,
        );
        if (!emptiedCurrentDelivery && accepted.length === 0) continue;
        const effectiveCohort = emptiedCurrentDelivery ? { ...cohort, delivery: null } : cohort;
        const taskIds = new Set(accepted.flatMap(({ ownership }) => ownership.taskIds));
        const nextTaskStates = new Map(
          projection.subagents
            .filter(
              (task) =>
                task.origin === "app_owned" &&
                task.runId === parentRun.id &&
                taskIds.has(task.id) &&
                task.completionDelivery?.state === "delivered",
            )
            .map((task) => [task.id, { state: "pending" as const, observedByRunId: null }]),
        );
        const now = yield* DateTime.now;
        // Interrupted marks a dropped wake as handed to a new one, so it is reopened only once.
        // It commits with the tasks' reset, so neither can land without the other.
        const toMark = emptiedCurrentDelivery ? [...accepted, currentDeliverySteer] : accepted;
        const markers = toMark.map(({ item }) => ({
          type: "turn-item.updated" as const,
          threadId,
          runId,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          providerInstanceId: parentRun.providerInstanceId,
          occurredAt: now,
          payload: { ...item, status: "interrupted" as const, completedAt: now, updatedAt: now },
        }));
        if (!emptiedCurrentDelivery && nextTaskStates.size === 0) {
          yield* writeSystemEvents(markers);
          continue;
        }
        yield* settleDelegatedCompletionTasks({
          projection,
          parentRun,
          cohort: effectiveCohort,
          nextTaskStates,
          now,
          leadingEvents: markers,
          ...(hostRun?.status === "failed" ? { reopenedFromRunId: runId } : {}),
        });
      }
    },
  );

  /**
   * Releases an emptied steered delivery whose host run has already ended and has no pending
   * notification or in-flight steer left, reserving any pending siblings behind it.
   */
  const reconcileEmptiedSteeredDeliveries = Effect.fn(
    "Orchestrator.reconcileEmptiedSteeredDeliveries",
  )(function* (threadId: ThreadId, hostRunId: RunId) {
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [hostRunId],
      messageRoles: ["user"],
    });
    const delegated = messages.filter(
      (message) => message.delegatedCompletion !== undefined && message.role === "user",
    );
    if (delegated.length === 0) return;
    const parentRunIds = [
      ...new Set(delegated.map((message) => message.delegatedCompletion!.parentRunId)),
    ];
    const { thread, runs, subagents, turnItems } = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "subagents", "turnItems"],
      {
        runIds: [hostRunId, ...parentRunIds],
        subagentRunIds: parentRunIds,
        omitSettledSubagents: true,
        turnItemRunIds: [hostRunId],
        turnItemTypes: ["notification"],
        turnItemStatuses: ["pending"],
      },
    );
    const hostRun = runs.find((run) => run.id === hostRunId);
    if (hostRun === undefined || delegatedTaskTerminalStatus(hostRun.status) === null) return;
    const stopped = yield* projectionStore.hasRunInterruptRequest(threadId, hostRunId);
    const pendingItemIds = new Set(turnItems.map((item) => item.id));
    for (const message of delegated) {
      const ownership = message.delegatedCompletion!;
      if (hostRun.userMessageId === message.id) continue;
      const parentRun = runs.find((run) => run.id === ownership.parentRunId);
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort === undefined ||
        cohort.disposition !== "open" ||
        delivery == null ||
        delivery.messageId !== message.id ||
        delivery.generation !== ownership.generation ||
        delivery.taskIds.length > 0
      ) {
        continue;
      }
      const itemId = idAllocator.derive.userTurnItem({ messageId: message.id });
      if (pendingItemIds.has(itemId)) continue;
      const inFlight = yield* effectOutbox.steersInFlight({ threadId, messageId: message.id });
      if (inFlight.length > 0) continue;
      const now = yield* DateTime.now;
      if (stopped) {
        yield* writeSystemEvents(
          [
            {
              type: "run.updated",
              threadId,
              runId: parentRun.id,
              ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
              providerInstanceId: parentRun.providerInstanceId,
              occurredAt: now,
              payload: { ...parentRun, delegatedCompletion: { ...cohort, delivery: null } },
            },
          ],
          [],
          { updateDelegatedCompletionOnly: true },
        );
        continue;
      }
      yield* settleDelegatedCompletionTasks({
        projection: { thread, subagents },
        parentRun,
        cohort: { ...cohort, delivery: null },
        nextTaskStates: new Map(),
        now,
        ...(hostRun.status === "failed" ? { reopenedFromRunId: hostRunId } : {}),
      });
    }
  });

  /**
   * Reserves and offers a wake for any terminal delegated task left `pending` in an open cohort
   * whose active delivery slot is empty (e.g. after a crash or race that cleared `cohort.delivery`).
   */
  const reconcileOrphanedPendingTasks = Effect.fn("Orchestrator.reconcileOrphanedPendingTasks")(
    function* (threadId: ThreadId) {
      const reconciled = new Set<RunId>();
      const { thread, subagents } = yield* projectionStore.getThreadRecords(
        threadId,
        ["subagents"],
        { omitSettledSubagents: true },
      );
      if (thread.archivedAt !== null || thread.deletedAt !== null) return reconciled;
      const pendingByRunId = new Map<RunId, Array<OrchestrationV2Subagent>>();
      for (const task of subagents) {
        if (
          task.origin !== "app_owned" ||
          task.runId === null ||
          task.completionDelivery?.state !== "pending" ||
          !isTerminalDelegatedTaskStatus(task.status)
        ) {
          continue;
        }
        const bucket = pendingByRunId.get(task.runId);
        if (bucket === undefined) pendingByRunId.set(task.runId, [task]);
        else bucket.push(task);
      }
      if (pendingByRunId.size === 0) return reconciled;
      // Honor Stop and held queues: never auto-start a wake on a stopped or held thread.
      const { runs: threadControlRuns } = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs"],
        { runStatuses: ["queued"], includeLatestExecutedRun: true },
      );
      if (threadControlRuns.some((run) => run.status === "queued" && run.queueHeld === true)) {
        return reconciled;
      }
      const latestRun = latestExecutedRun(threadControlRuns);
      if (
        latestRun !== null &&
        (yield* projectionStore.hasRunInterruptRequest(threadId, latestRun.id))
      ) {
        return reconciled;
      }
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [...pendingByRunId.keys()],
      });
      for (const [parentRunId, tasks] of pendingByRunId) {
        const parentRun = runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined || parentRun.status === "rolled_back") continue;
        if (yield* projectionStore.hasRunInterruptRequest(threadId, parentRun.id)) continue;
        const cohort = parentRun.delegatedCompletion;
        if ((cohort?.disposition ?? "open") !== "open" || cohort?.delivery != null) continue;
        const parentIsLive = hasLiveRun({ runs: [parentRun] });
        if (!tasks.some((task) => !parentIsLive || task.completionWake === "always")) continue;
        const now = yield* DateTime.now;
        yield* settleDelegatedCompletionTasks({
          projection: { thread, subagents: tasks },
          parentRun,
          cohort: cohort ?? { disposition: "open", nextGeneration: 1, delivery: null },
          nextTaskStates: new Map(),
          now,
          ...(latestRun?.status === "failed" ? { reopenedFromRunId: latestRun.id } : {}),
        });
        reconciled.add(parentRun.id);
      }
      return reconciled;
    },
  );

  const reconcileGuardedSteeredHost = Effect.fnUntraced(function* (
    threadId: ThreadId,
    hostRunId: RunId,
  ) {
    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
      runIds: [hostRunId],
    });
    const hostRun = runs.find((run) => run.id === hostRunId);
    if (
      hostRun === undefined ||
      delegatedTaskTerminalStatus(hostRun.status) === null ||
      (yield* awaitsCheckpointCapture(hostRun))
    ) {
      return;
    }
    yield* reconcileEmptiedSteeredDeliveries(threadId, hostRun.id);
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [hostRun.id],
      messageRoles: ["user"],
    });
    const parentRunIds = new Set(
      messages.flatMap((candidate) =>
        candidate.delegatedCompletion !== undefined && candidate.id !== hostRun.userMessageId
          ? [candidate.delegatedCompletion.parentRunId]
          : [],
      ),
    );
    yield* offerEachDelegatedCompletionDelivery(threadId, parentRunIds);
  });

  const retryDelegatedCompletionDeliverySettlement =
    /* Retries only; recoverDelegatedTask or finalizeDelegatedCompletionDelivery owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
      const message = yield* projectionStore.getRunMessage(threadId, runId);
      if (message?.delegatedCompletion !== undefined) {
        // A prior attempt may have committed the next generation before offering its wake.
        yield* offerDelegatedCompletionDelivery(threadId, message.delegatedCompletion.parentRunId);
        yield* finalizeDelegatedCompletionDelivery(threadId, runId);
      }
      yield* acceptReadResults(threadId, [runId]);
      yield* reopenUnreadDelegatedSteers(threadId, runId);
      yield* reconcileEmptiedSteeredDeliveries(threadId, runId);
      // A prior reopen or emptied-steer settle may have committed a replacement delivery before failing to offer it.
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId],
        messageRoles: ["user"],
      });
      const parentRunIds = new Set(
        messages.flatMap((candidate) =>
          candidate.delegatedCompletion !== undefined && candidate.id !== message?.id
            ? [candidate.delegatedCompletion.parentRunId]
            : [],
        ),
      );
      yield* offerEachDelegatedCompletionDelivery(threadId, parentRunIds);
    });

  // The acceptance touches one wake, its parent run and that run's unsettled tasks; the
  // bulk of a long dispatcher thread stays unread. The reads are separate statements, not
  // one transaction: writers to the parent's runs and subagents hold the thread dispatch
  // or subagent-parent lock this command already runs under.
  const readNotificationAcceptance = Effect.fn("Orchestrator.readNotificationAcceptance")(
    function* (threadId: ThreadId, messageId: OrchestrationV2ConversationMessage["id"]) {
      const thread = yield* projectionStore.getThread(threadId);
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [messageId],
        messageRoles: ["user"],
      });
      const message = messages.find((row) => row.id === messageId);
      if (message?.delegatedCompletion === undefined) {
        return { thread, runs: [], messages: [], subagents: [] };
      }
      const ownership = message.delegatedCompletion;
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [ownership.parentRunId],
      });
      const parentRun = runs.find((run) => run.id === ownership.parentRunId);
      if (parentRun === undefined) {
        return { thread, runs: [], messages: [message], subagents: [] };
      }
      // No capture hold: a held run reads `waiting`, which is no more live than `completed`,
      // and the sink keeps only delegatedCompletion from the acceptance's run update.
      const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
        subagentRunIds: [parentRun.id],
        omitSettledSubagents: true,
      });
      return { thread, runs: [parentRun], messages: [message], subagents };
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const dispatchNotificationAccepted = Effect.fn("orchestrationV2.notificationAccepted")(function* (
    command: Extract<OrchestrationV2Command, { type: "notification.delivery.accept" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* readNotificationAcceptance(command.threadId, command.messageId);
    const now = yield* DateTime.now;
    // A wake whose run ended before this acceptance landed, still unread, stays undelivered
    // so it is offered again; that run's end already passed the reopen of accepted wakes.
    const hostRunId = projection.messages[0]?.runId ?? null;
    const readHost = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const hostRun =
      hostRunId === null
        ? undefined
        : (yield* readHost(
            projectionStore.getThreadRecords(command.threadId, ["runs"], { runIds: [hostRunId] }),
          )).runs.find((run) => run.id === hostRunId);
    // Once a wake has moved onto its own run (e.g. requeued held by requeueUnreadSteers),
    // that run settles it via finalizeDelegatedCompletionDelivery rather than a late steer accept.
    const movedToOwnRun = hostRun?.userMessageId === command.messageId;
    const hostEnded =
      !movedToOwnRun &&
      hostRun !== undefined &&
      delegatedTaskTerminalStatus(hostRun.status) !== null;
    const unreadTurnItem = hostEnded
      ? (yield* readHost(
          projectionStore.getThreadRecords(command.threadId, ["turnItems"], {
            turnItemRunIds: [hostRunId!],
            turnItemTypes: ["notification"],
            turnItemStatuses: ["pending", "cancelled"],
          }),
        )).turnItems.find(
          (item) => item.id === idAllocator.derive.userTurnItem({ messageId: command.messageId }),
        )
      : undefined;
    const unreadAfterEnd = unreadTurnItem !== undefined;
    const stoppedAfterEnd =
      hostRunId !== null &&
      unreadAfterEnd &&
      (yield* readHost(projectionStore.hasRunInterruptRequest(command.threadId, hostRunId)));
    let parentRunId: RunId | undefined;
    if (movedToOwnRun) {
      // No-op: skip accepting and skip re-offering while the wake owns its own run.
    } else if (stoppedAfterEnd) {
      // Stop dropped this wake on purpose: retire a cancelled or emptied delivery without
      // re-offering, while leaving pending wakes with remaining tasks for requeueUnreadSteers.
      const message = projection.messages.find((row) => row.id === command.messageId);
      const ownership = message?.delegatedCompletion;
      const parentRun = projection.runs.find((run) => run.id === ownership?.parentRunId);
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun !== undefined &&
        cohort !== undefined &&
        cohort.disposition === "open" &&
        delivery != null &&
        delivery.messageId === command.messageId &&
        delivery.generation === ownership?.generation &&
        (unreadTurnItem.status === "cancelled" || delivery.taskIds.length === 0)
      ) {
        const emitEvent = emit(events, command);
        const deliveryTaskIds = new Set(delivery.taskIds);
        for (const task of projection.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.runId !== parentRun.id ||
            !deliveryTaskIds.has(task.id) ||
            task.completionDelivery?.state !== "claimed"
          ) {
            continue;
          }
          yield* emitEvent({
            type: "subagent.updated",
            threadId: command.threadId,
            runId: parentRun.id,
            nodeId: task.id,
            driver: task.driver,
            providerInstanceId: task.providerInstanceId,
            occurredAt: now,
            payload: {
              ...task,
              completionDelivery: { state: "disposed", observedByRunId: null },
              updatedAt: now,
            },
          });
        }
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: parentRun.id,
          providerInstanceId: parentRun.providerInstanceId,
          occurredAt: now,
          payload: { ...parentRun, delegatedCompletion: { ...cohort, delivery: null } },
        });
        parentRunId = parentRun.id;
      }
    } else if (!unreadAfterEnd) {
      const stoppedHost =
        hostEnded &&
        (yield* readHost(projectionStore.hasRunInterruptRequest(command.threadId, hostRun.id)));
      parentRunId = yield* acceptDelegatedCompletionDelivery({
        command,
        events,
        projection,
        messageId: command.messageId,
        now,
        ...(hostEnded && hostRun.status === "failed" ? { reopenedFromRunId: hostRun.id } : {}),
        ...(stoppedHost ? { skipNextDelivery: true } : {}),
      });
    }
    if (parentRunId === undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
    }
    return {
      ...(parentRunId === undefined ? {} : { parentRunId }),
      ...(movedToOwnRun || stoppedAfterEnd ? { skipDelegatedCompletionOffer: true as const } : {}),
    };
  });

  const dispatchUnsupported = (command: OrchestrationV2ServerCommand) =>
    Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      }),
    );

  type PendingRestartStop = Pick<Parameters<typeof markStoppedRun>[0], "thread" | "run">;

  const dispatchOnce = Effect.fn("orchestrationV2.dispatch.once")(function* (
    command: DispatchCommand,
    cascadeIds: ReadonlyArray<ThreadId>,
    pendingRestartStop: PendingRestartStop | undefined,
  ): Effect.fn.Return<
    {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: {
        readonly threadIds?: ReadonlyArray<ThreadId>;
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
      readonly updateDelegatedCompletionOnlyRunId?: RunId;
      readonly skipDelegatedCompletionOffer?: true;
      readonly deferredReconcileHostRunId?: RunId;
    },
    OrchestratorV2Error
  > {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
    let cancelUnsettledEffects:
      | {
          readonly threadIds?: ReadonlyArray<ThreadId>;
          readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
          readonly reason: string;
        }
      | undefined;
    let updateDelegatedCompletionOnlyRunId: RunId | undefined;
    let skipDelegatedCompletionOffer: true | undefined;
    let deferredReconcileHostRunId: RunId | undefined;
    switch (command.type) {
      case "thread.create": {
        yield* dispatchThreadCreate(command, events);
        const initialMessage = threadCreateInitialMessage(command);
        if (initialMessage !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(initialMessage, events, effects);
        }
        break;
      }
      case "thread.visit":
        yield* dispatchThreadVisit(command, events);
        break;
      case "thread.auto-settle": {
        // Recheck live state; changes and explicit overrides take precedence over the sweep snapshot.
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (
          thread.settledOverride !== null ||
          DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} changed before automatic settlement.`,
          });
        }
        const { runs, runtimeRequests } = yield* loadProjectionForCommand(
          command,
          ["runs", "runtimeRequests"],
          { runtimeRequestStatuses: ["pending"] },
        );
        if (runtimeRequests.length > 0) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The thread is waiting for a runtime request.",
          });
        }
        const latest = latestExecutedRun(runs);
        // latestExecutedRun skips a continuation cancelled by another restart before it started.
        if (
          latest !== null &&
          (yield* restartBlocksAutoSettlement(latestContinuation(runs, latest)).pipe(
            mapDispatchError(command),
          ))
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The thread is waiting for a restart continuation.",
          });
        }
        if (
          isDelegatedAppThread(thread) &&
          latest?.status === "failed" &&
          latest.providerInstanceId === thread.providerInstanceId
        ) {
          const { turnItems } = yield* loadProjectionForCommand(command, ["turnItems"], {
            turnItemTypes: ["error"],
            turnItemStatuses: ["failed"],
            turnItemRunId: latest.id,
          });
          if (latestRootProviderFailure(latest, turnItems)?.class === "usage_limit") {
            // Arming and settlement share this lock, including commits at the snapshot's timestamp.
            const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
            const now = yield* DateTime.now;
            const recoveries = yield* projectionStore
              .getLimitRecoveryCandidates({
                threadId: thread.id,
                now,
                autoResume: settings.autoResumeLimitedThreads,
                snooze: settings.snoozeLimitedThreads,
                includePendingResumes: true,
              })
              .pipe(mapDispatchError(command));
            const recovery = recoveries[0];
            const arm =
              recovery &&
              limitRecoveryCommand(
                recovery,
                settings.autoResumeLimitedThreads,
                DateTime.toEpochMillis(now),
                settings.snoozeLimitedThreads,
              );
            const expectedRecoveryResetIso = recovery
              ? normalizeLimitRecoveryReset(
                  recovery.usageLimitResetAt,
                  DateTime.toEpochMillis(recovery.latestRunCompletedAt ?? recovery.updatedAt),
                )?.resetIso
              : undefined;
            const armed =
              recovery?.limitRecovery?.autoResume &&
              recovery.limitRecovery.runId === recovery.latestRunId &&
              recovery.limitRecovery.resetAt === expectedRecoveryResetIso;
            if (
              armed ||
              (arm?.type === "thread.metadata.update" &&
                arm.limitRecovery?.autoResume &&
                !(yield* stopReachedRun(command, thread.id, arm.limitRecovery.runId)))
            ) {
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "The delegated thread is waiting for usage-limit recovery.",
              });
            }
          }
        }
        // The completion reaction starts or holds the queue just after a run ends; settling
        // first would cancel an automatic wake it was about to start.
        const hasQueuedRun = runs.some((run) => run.status === "queued");
        // Immediate delegated fast-settle (no settledAt) waits while a follow-up is queued;
        // inactivity settlement carries settledAt and cancels held automatic runs like normal.
        if (hasQueuedRun && isDelegatedAppThread(thread) && command.settledAt === undefined) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} has a queued run and cannot auto-settle.`,
          });
        }
        const endedAt = latest?.completedAt;
        if (
          endedAt != null &&
          hasQueuedRun &&
          Math.abs(DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(endedAt)) <
            QUEUED_TURN_START_GRACE_MS
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} has a queued run that may still start.`,
          });
        }
        yield* dispatchThreadMutation(
          {
            type: "thread.settle",
            commandId: command.commandId,
            threadId: command.threadId,
            ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
          },
          events,
          effects,
          "auto-settle",
        );
        break;
      }
      case "thread.delete": {
        const now = yield* DateTime.now;
        const planDeletion = Effect.fn("Orchestrator.planDeletion")(function* (
          deletion: typeof command,
        ) {
          const projection = yield* projectionStore
            .getThreadRecords(
              deletion.threadId,
              [
                "runs",
                "attempts",
                "nodes",
                "providerTurns",
                "runtimeRequests",
                "subagents",
                "providerSessions",
              ],
              // The plan cancels only active runs' work, so finished runs' history stays unread.
              { recentCommandRuns: { keepRunIds: [] }, runtimeRequestStatuses: ["pending"] },
            )
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: deletion.threadId, cause }),
              ),
            );
          return yield* mapDispatchError(command)(
            planThreadDeletion({
              command: deletion,
              projection,
              attachmentIds: yield* projectionStore
                .getThreadAttachmentIds(deletion.threadId)
                .pipe(mapDispatchError(command)),
              now,
              idAllocator,
            }),
          );
        });
        // Checked under the thread lock: a message sent since the client looked keeps the thread.
        if (command.onlyIfUnused === true) {
          const usage = yield* projectionStore
            .getThreadRecords(command.threadId, ["runs", "messages"])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          if (usage.runs.length > 0 || usage.messages.length > 0) {
            return { events: [], effects: [] };
          }
        }
        // The dispatch wrapper holds each cascaded thread's lock, so none can commit after this plan.
        const plans = [
          yield* planDeletion(command),
          ...(yield* Effect.forEach(cascadeIds, (threadId) =>
            planDeletion({
              ...command,
              commandId: CommandId.make(`${command.commandId}:cascade:${threadId}`),
              threadId,
            }),
          )),
        ];
        return {
          events: plans.flatMap((plan) => plan.events),
          effects: plans.flatMap((plan) => plan.effects),
          // Turn starts retry past their budget while a run is starting, so one queued ahead would
          // hold the deletion's cleanup forever; a continuation would hold off the purge, and a late
          // title would bring text back.
          cancelUnsettledEffects: {
            threadIds: [command.threadId, ...cascadeIds],
            effectTypes: [
              "provider-turn.start",
              "provider-turn.restart",
              "provider-runtime.continue",
              "thread-title.generate",
              "provider-thread.rollback",
            ],
            reason: `Thread ${command.threadId} was deleted.`,
          },
        };
      }
      case "thread.archive":
      case "thread.unarchive": {
        const parentArchivedAt = (yield* findThread(command.threadId))?.archivedAt ?? null;
        yield* dispatchThreadMutation(command, events, effects);
        const archivedThreadIds: Array<ThreadId> =
          command.type === "thread.archive" ? [command.threadId] : [];
        // Unarchive restores the side chats this parent's archive took, not ones archived before it.
        for (const threadId of cascadeIds) {
          const sideChatArchivedAt = (yield* findThread(threadId))?.archivedAt ?? null;
          const follows =
            command.type === "thread.archive"
              ? sideChatArchivedAt === null
              : sideChatArchivedAt !== null &&
                parentArchivedAt !== null &&
                DateTime.toEpochMillis(sideChatArchivedAt) >=
                  DateTime.toEpochMillis(parentArchivedAt);
          if (!follows) continue;
          const applied = yield* dispatchThreadMutation(
            {
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            },
            events,
            effects,
            // A busy side chat stays active without blocking its parent's archive.
            "side-chat",
          );
          if (command.type === "thread.archive" && applied) {
            archivedThreadIds.push(threadId);
          }
        }
        if (command.type === "thread.archive") {
          cancelUnsettledEffects = {
            threadIds: archivedThreadIds,
            effectTypes: ["provider-runtime.continue"],
            reason: `Thread ${command.threadId} was archived.`,
          };
        }
        break;
      }
      case "thread.settle":
      case "thread.snooze":
      case "provider.switch":
        yield* dispatchThreadMutation(command, events, effects);
        cancelUnsettledEffects = {
          effectTypes: ["provider-runtime.continue"],
          reason:
            command.type === "thread.settle"
              ? `Thread ${command.threadId} was settled.`
              : command.type === "thread.snooze"
                ? `Thread ${command.threadId} was snoozed.`
                : `Provider switched on thread ${command.threadId}.`,
        };
        break;
      case "thread.model-selection.set":
        yield* dispatchThreadMutation(command, events, effects);
        if ((yield* Ref.get(events)).some((event) => event.type === "thread.provider-switched")) {
          cancelUnsettledEffects = {
            effectTypes: ["provider-runtime.continue"],
            reason: `Provider switched on thread ${command.threadId}.`,
          };
        }
        break;
      case "thread.unsettle":
      case "thread.unsnooze":
      case "thread.auto-settle.set":
      case "thread.pin":
      case "thread.unpin":
      case "thread.pin.reorder":
      case "thread.active.reorder":
      case "thread.tag.set":
      case "thread.group.set":
      case "thread.tool-overrides.set":
      case "thread.mark-unread":
      case "thread.pull-request.link":
      case "thread.pull-request.unlink":
      case "thread.pull-request-link.sync":
      case "thread.issue.link":
      case "thread.issue.unlink":
      case "thread.pull-request.watch":
      case "thread.pull-request.sync":
      case "thread.title.regeneration.complete":
      case "thread.title.refresh":
      case "thread.workspace.move":
      case "thread.runtime-mode.set":
      case "thread.interaction-mode.set":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.metadata.update": {
        const continuation = metadataUpdateContinuation(command);
        if (continuation !== undefined) {
          const thread = yield* refuseNativeSubagentMessage(command);
          yield* refuseMovedThread(command, thread.handoff);
        }
        yield* dispatchThreadMutation(command, events, effects);
        if (continuation !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(continuation, events, effects);
          yield* recordSubagentFollowup(continuation, events).pipe(mapDispatchError(command));
        }
        break;
      }
      case "thread.pull-request-watch.checks-reopen":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.pull-request-watch.sync":
        yield* dispatchPullRequestWatchSync(command, events, effects);
        break;
      case "provider-session.detach":
        yield* dispatchProviderSessionDetach(command, events, effects);
        break;
      case "thread.project.adopt-folder":
        yield* dispatchThreadProjectAdoptFolder(command, events);
        break;
      case "message.dispatch": {
        const thread = yield* refuseNativeSubagentMessage(command);
        yield* refuseMovedThread(command, thread.handoff);
        cancelUnsettledEffects = yield* dispatchMessage(command, events, effects);
        yield* recordSubagentFollowup(command, events).pipe(mapDispatchError(command));
        break;
      }
      case "notification.delivery.accept": {
        const accepted = yield* dispatchNotificationAccepted(command, events);
        updateDelegatedCompletionOnlyRunId = accepted.parentRunId;
        skipDelegatedCompletionOffer = accepted.skipDelegatedCompletionOffer;
        break;
      }
      case "prepared-run.release":
        yield* dispatchPreparedRunRelease(command, events, effects);
        break;
      case "prepared-run.progress":
        yield* dispatchPreparedRunProgress(command, events);
        break;
      case "prepared-run.fail":
        yield* dispatchPreparedRunFail(command, events);
        break;
      case "prepared-run.retry":
        yield* dispatchPreparedRunRetry(command, events);
        break;
      case "runtime-request.respond":
        yield* dispatchRuntimeRequestRespond(command, events, effects);
        break;
      case "thread.user-input.dismiss":
        yield* dispatchThreadUserInputDismiss(command, events, effects);
        break;
      case "subagent.stop":
        yield* dispatchSubagentStop(command, events, effects);
        break;
      case "run.interrupt":
        if (pendingRestartStop !== undefined) {
          yield* markStoppedRun({
            ...pendingRestartStop,
            command,
            events,
            now: yield* DateTime.now,
          });
          cancelUnsettledEffects = {
            effectTypes: ["provider-runtime.continue"],
            reason: command.reason ?? RUN_STOPPED_BY_USER_REASON,
          };
          break;
        }
        cancelUnsettledEffects = yield* dispatchRunInterrupt(command, events, effects);
        if (command.holdQueue === true) {
          const stopReason = command.reason ?? RUN_STOPPED_BY_USER_REASON;
          cancelUnsettledEffects =
            cancelUnsettledEffects === undefined
              ? { effectTypes: ["provider-runtime.continue"], reason: stopReason }
              : cancelUnsettledEffects.effectTypes.includes("provider-runtime.continue")
                ? cancelUnsettledEffects
                : {
                    ...cancelUnsettledEffects,
                    effectTypes: [
                      ...cancelUnsettledEffects.effectTypes,
                      "provider-runtime.continue",
                    ],
                  };
          // Stop must still commit when a child can't be read, so a failed repair's
          // partial events are dropped.
          const repairEvents = yield* Ref.make(yield* Ref.get(events));
          const repaired = yield* Effect.exit(
            loadProjectionForCommand(command, ["subagents", "turnItems"], {
              turnItemTypes: ["subagent"],
              turnItemStatuses: ["pending", "running", "waiting"],
            }).pipe(
              Effect.flatMap((projection) =>
                cancelIdleOrphans({ command, events: repairEvents, projection }),
              ),
            ),
          );
          if (Exit.isSuccess(repaired)) yield* Ref.set(events, yield* Ref.get(repairEvents));
          else
            yield* Effect.logWarning("Stop could not cancel orphaned delegated follow-ups", {
              threadId: command.threadId,
              cause: repaired.cause,
            });
          yield* Ref.update(effects, (existing) => [
            ...existing,
            delegatedTasksStopEffect(command),
          ]);
        }
        break;
      case "thread.stop":
        cancelUnsettledEffects = yield* dispatchThreadStop(command, events, effects);
        break;
      case "queued-message.promote-to-steer":
        cancelUnsettledEffects = yield* dispatchQueuedMessagePromoteToSteer(
          command,
          events,
          effects,
        );
        break;
      case "steer.send-now":
        yield* dispatchSteerSendNow(command, events, effects);
        break;
      case "queued-run.steer-target-ended":
        yield* dispatchQueuedRunSteerTargetEnded(command, events);
        break;
      case "queued-run.start":
      case "queue.resume": {
        const { thread, runs } = yield* loadProjectionForCommand(command, ["runs"], {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
          includeLatestExecutedRun: true,
        });
        if (thread.archivedAt !== null || thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is not active.`,
          });
        }
        const queued = runs.filter((run) => run.status === "queued");
        const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
          messageIds: queued.map((run) => run.userMessageId),
          messageRoles: ["user"],
        });
        const projection = { thread, runs, messages };
        const selectedRunId = command.type === "queued-run.start" ? command.runId : undefined;
        // The queue, or another client, can start it before the tap, or its resend, lands.
        const selectedRunRecord =
          selectedRunId === undefined
            ? undefined
            : (projection.runs.find((run) => run.id === selectedRunId) ??
              (yield* loadProjectionForCommand(command, ["runs"], { runIds: [selectedRunId] }))
                .runs[0]);
        if (
          selectedRunRecord !== undefined &&
          selectedRunRecord.status !== "queued" &&
          (isActiveRun(selectedRunRecord) || selectedRunRecord.startedAt !== null)
        ) {
          break;
        }
        const selectedRun = queued.find((run) => run.id === selectedRunId);
        if (selectedRunId !== undefined) {
          const selectedMessage = projection.messages.find(
            (message) => message.id === selectedRun?.userMessageId,
          );
          if (
            selectedRun === undefined ||
            selectedMessage === undefined ||
            selectedMessage.delegatedCompletion !== undefined ||
            selectedMessage.notification !== undefined ||
            projection.runs.some(isActiveRun)
          ) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "A queued user message can only be sent now while the thread is stopped.",
            });
          }
        }
        const nextRun = selectedRun ?? queuedRunsInDeliveryOrder(projection)[0];
        const nextInstanceId =
          nextRun === undefined
            ? projection.thread.providerInstanceId
            : queuedRunModelSelection(projection, nextRun).instanceId;
        // A manual start only honors a usage limit on the latest executed run.
        const latest = latestExecutedRun(runs);
        if (latest?.status === "failed" && latest.providerInstanceId === nextInstanceId) {
          const failure = yield* loadProjectionForCommand(
            command,
            ["turnItems", "providerSessions"],
            {
              turnItemTypes: ["error"],
              turnItemStatuses: ["failed"],
              turnItemRunId: latest.id,
            },
          );
          if (usageLimitHoldsQueue({ ...failure, runs }, nextInstanceId)) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Continue the limited thread before resuming its queue.",
            });
          }
        }
        if (
          selectedRun !== undefined &&
          instanceDisabledForProject(
            yield* serverSettings.getSettings.pipe(Effect.orDie),
            projection.thread.projectId,
            nextInstanceId,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Provider instance ${nextInstanceId} is disabled for this project. Choose another provider or enable it before sending this message.`,
          });
        }
        // A later run can finish while an older worktree setup still blocks the queue.
        if (
          thread.worktreePath === null &&
          worktreeSetupPending(
            yield* loadProjectionForCommand(command, ["runs"], {
              runStatuses: ["failed", "interrupted"],
            }),
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Retry worktree setup or choose a workspace before resuming the queue.",
          });
        }
        const now = yield* DateTime.now;
        for (const run of queued) {
          // Sent now, a held steer is a message of its own: its turn is over, and its release
          // may not have run yet.
          if (
            command.type === "queued-run.start" &&
            run.id === selectedRun?.id &&
            run.steerWhenReadyRunId !== undefined
          ) {
            const { steerWhenReadyRunId: _target, ...released } = run;
            yield* releaseHeldSteer(
              command,
              events,
              { ...released, queueHeld: false },
              projection.messages.find((message) => message.id === run.userMessageId),
            );
            continue;
          }
          yield* emit(
            events,
            command,
          )({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, queueHeld: false },
          });
        }
        if (queued.length === 0) {
          yield* emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt: now,
            payload: projection.thread,
          });
        } else if (!projection.runs.some(isActiveRun)) {
          cancelUnsettledEffects = {
            effectTypes: ["provider-runtime.continue"],
            reason: "Superseded by resumed queued run.",
          };
        }
        break;
      }
      case "queued-run.reorder":
        yield* dispatchQueuedRunReorder(command, events);
        break;
      case "queued-run.cancel":
        yield* dispatchQueuedRunCancel(command, events);
        break;
      case "queued-run.edit":
        yield* dispatchQueuedRunEdit(command, events, effects);
        break;
      case "run.output.submit":
        yield* dispatchRunOutputSubmit(command, events);
        break;
      case "checkpoint.rollback":
        yield* dispatchCheckpointRollback(command, events, effects);
        cancelUnsettledEffects = {
          effectTypes: ["provider-runtime.continue"],
          reason: `Superseded by rollback ${command.commandId}.`,
        };
        break;
      case "checkpoint.rollback.fail":
        yield* dispatchCheckpointRollbackFail(command, events);
        break;
      case "runtime-request.delivery.fail":
        yield* dispatchRuntimeRequestDeliveryFail(command, events);
        break;
      case "thread.background-work.settle":
        cancelUnsettledEffects = yield* dispatchBackgroundWorkSettle(command, events, effects);
        break;
      case "thread.interrupt.unresponsive":
        yield* dispatchInterruptUnresponsive(command, events);
        break;
      case "thread.fork":
        yield* dispatchThreadFork(command, events);
        break;
      case "thread.merge_back":
        yield* dispatchThreadMergeBack(command, events);
        break;
      case "delegated_task.request":
        yield* dispatchDelegatedTaskRequest(command, events, effects);
        break;
      case "delegated_task.remote.request":
        yield* dispatchRemoteDelegatedTaskRequest(command, events);
        break;
      case "thread.handoff.update":
        yield* dispatchThreadHandoffUpdate(command, events);
        break;
      case "thread.link-origin.adopt":
        yield* dispatchThreadLinkOriginAdopt(command, events);
        break;
      case "delegated_task.remote.complete":
        yield* dispatchRemoteDelegatedTaskComplete(command, events);
        break;
      case "delegated_task.remote.start":
        yield* dispatchRemoteDelegatedTaskStart(command, events);
        break;
      case "delegated_task.remote.stop":
        yield* dispatchRemoteDelegatedTaskStop(command, events);
        break;
      case "delegated_task.wake-policy":
        updateDelegatedCompletionOnlyRunId = yield* dispatchDelegatedTaskWakePolicy(
          command,
          events,
        );
        break;
      case "delegated_task.completion-delivery.acknowledge":
      case "delegated_task.completion-delivery.dispose": {
        const resolved = yield* dispatchDelegatedTaskCompletionDeliveryResolution(command, events);
        updateDelegatedCompletionOnlyRunId = resolved.parentRunId;
        deferredReconcileHostRunId = resolved.deferredReconcileHostRunId;
        break;
      }
      case "thread.created.record":
        yield* dispatchCreatedThreadRecord(command, events);
        break;
      case "secret_request.record":
        yield* dispatchSecretRequestRecord(command, events);
        break;
      case "handoff_request.record":
        yield* dispatchHandoffRequestRecord(command, events);
        break;
      case "link_request.record":
        yield* dispatchLinkRequestRecord(command, events, effects);
        break;
      case "code_exec_request.record":
        yield* dispatchCodeExecRequestRecord(command, events);
        break;
      case "code_exec.record":
        yield* dispatchCodeExecRecord(command, events, effects);
        break;
      case "code-exec.stop":
        yield* dispatchCodeExecStop(command, events);
        break;
      default:
        return yield* dispatchUnsupported(command);
    }
    return {
      events: yield* unholdRunUpdates(yield* Ref.get(events)).pipe(mapDispatchError(command)),
      effects: yield* Ref.get(effects),
      ...(cancelUnsettledEffects === undefined ? {} : { cancelUnsettledEffects }),
      ...(updateDelegatedCompletionOnlyRunId === undefined
        ? {}
        : { updateDelegatedCompletionOnlyRunId }),
      ...(skipDelegatedCompletionOffer === undefined ? {} : { skipDelegatedCompletionOffer }),
      ...(deferredReconcileHostRunId === undefined ? {} : { deferredReconcileHostRunId }),
    };
  });

  const replayCommandReceipt = Effect.fn("orchestrationV2.dispatch.replayReceipt")(function* (
    command: OrchestrationV2ServerCommand,
    receipt: CommandReceiptV2,
  ) {
    if (receipt.status === "rejected") {
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: receipt.error ?? "Previously rejected.",
      });
    }
    const dispatchThreadId = commandThreadId(command);
    // Receipts only prove execution for the thread they were recorded against.
    if (receipt.threadId !== dispatchThreadId) {
      return yield* new OrchestratorCommandIdConflictError({
        commandId: command.commandId,
        commandType: command.type,
        receiptThreadId: receipt.threadId,
        commandThreadId: dispatchThreadId,
      });
    }
    const storedEvents = yield* eventSink.readByCommandId({ commandId: command.commandId }).pipe(
      Stream.runCollect,
      Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );
    return {
      sequence: receipt.resultSequence,
      storedEvents,
      replayed: true,
    } satisfies OrchestratorV2DispatchResult;
  });

  /**
   * `cascadeIds` are the live threads a command cascades to, read under their locks: side chats and
   * subagents for a delete, side chats for an archive or unarchive.
   */
  const dispatchCommandWithReceipt = Effect.fn("orchestrationV2.dispatch.withReceipt")(function* (
    command: DispatchCommand,
    cascadeIds: ReadonlyArray<ThreadId> = [],
    cancelledTask?: OrchestrationV2Subagent,
    pendingRestartStop?: PendingRestartStop,
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    // Invalidate before planning: a turn may start while this command holds the lock.
    if (
      command.type === "message.dispatch" ||
      command.type === "queued-message.promote-to-steer" ||
      command.type === "thread.delete"
    ) {
      checkedSteers.delete(command.threadId);
    }
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const existingReceipt = yield* commandReceipts.getByCommandId(command.commandId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );

    if (Option.isSome(existingReceipt)) {
      return yield* replayCommandReceipt(command, existingReceipt.value);
    }

    // Recheck under the lock; the user may have raised modes since sender preflight.
    const limit = yield* DispatchModeLimit;
    if (limit !== undefined) {
      // Fork and merge-back sources are unlocked; validate the modes copied by their dispatch.
      const threadId = commandThreadId(command);
      const shell = yield* projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      if (shell !== null) yield* refuseAboveDispatchModeLimit(command, threadId, shell);
    }

    // The run-end release can lag behind a new send, or a steer that reaches an ended run and so
    // starts as one: place that run's unread steers and start the queue first, so it waits behind.
    // A restart goes first, as it would have while its run ran, and a restart continuation resumes
    // the ended run; a steer follow-up takes its place first and starts the queue after it commits.
    let decided = command;
    if (
      command.type === "message.dispatch" &&
      command.restartContinuationOfRunId === undefined &&
      command.steerFollowUpOfRunId === undefined &&
      command.dispatchMode.type !== "restart_active" &&
      command.deliveryIntent !== "restart"
    ) {
      // A steer reaches the run active when it arrives. With none, or once that run has given
      // way to one the queue starts here, it resolves as a send, as intent resolution does idle.
      const latestActiveRunId = projectionStore
        .getThreadRecords(command.threadId, ["runs"], {
          runStatuses: ["preparing", "starting", "running", "waiting"],
        })
        .pipe(
          mapDispatchError(command),
          Effect.map(
            ({ runs }) => runs.filter(isActiveRun).toSorted((a, b) => b.ordinal - a.ordinal)[0]?.id,
          ),
        );
      const steerTarget = command.deliveryIntent === "steer" ? yield* latestActiveRunId : undefined;
      // Only the requeue sends a notice that names a missed run, after it placed the rest. That
      // notice stays pending until this commits, so a second read here would send it without end.
      const requeuesHeldNotice =
        command.steerMissedRunId !== undefined &&
        (command.notification !== undefined || command.delegatedCompletion !== undefined);
      const placeEndedRunsSteers = mapDispatchError(command)(
        (requeuesHeldNotice ? Effect.void : requeueUnreadSteers(command.threadId)).pipe(
          Effect.andThen(startNextQueuedRun(command.threadId, { latestRunEnded: true })),
        ),
      );
      yield* placeEndedRunsSteers;
      if (
        command.deliveryIntent === "steer" &&
        (steerTarget === undefined || (yield* latestActiveRunId) !== steerTarget)
      ) {
        // A provider failure ends a run outside this lock; one that ended after the first read
        // still places its unread steers ahead of this one.
        if (steerTarget !== undefined) yield* placeEndedRunsSteers;
        const { deliveryIntent: _steer, ...asSend } = command;
        decided = { ...asSend, dispatchMode: { type: "start_immediately" as const } };
      }
    }

    const plan = yield* dispatchOnce(decided, cascadeIds, pendingRestartStop).pipe(
      Effect.tap((planned) => refuseAboveRuntimeModeCeiling(command, planned.events)),
      Effect.filterOrFail(
        (planned) =>
          planned.events.length > 0 ||
          // A pending restart may already have a stop marker from another command.
          pendingRestartStop !== undefined ||
          isUnobservedAcknowledgement(command) ||
          command.type === "thread.background-work.settle" ||
          // A stale visit changes no read state.
          command.type === "thread.visit" ||
          // A read can answer a watch again before a push's reopen lands; nothing is left to clear.
          command.type === "thread.pull-request-watch.checks-reopen" ||
          // The title was renamed by hand, or another generation is already running.
          command.type === "thread.title.refresh" ||
          command.type === "thread.interrupt.unresponsive" ||
          // The agent already read the steer, or the selected message already started.
          command.type === "steer.send-now" ||
          command.type === "queued-run.start" ||
          command.type === "thread.stop" ||
          (command.type === "run.interrupt" && command.allowAlreadySettled === true) ||
          command.type === "subagent.stop" ||
          // A retried open, or a script's close after the user already answered its card.
          command.type === "code_exec_request.record" ||
          // The script already ended, or the item's Stop was clicked twice.
          command.type === "code-exec.stop" ||
          // A late progress or end record for an item already ended.
          command.type === "code_exec.record" ||
          command.type === "queued-run.reorder" ||
          // A group the thread already has changes nothing; a launch claims its command id this way.
          command.type === "thread.group.set" ||
          (command.type === "thread.delete" && command.onlyIfUnused === true),
        (_planned) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Command produced no domain events.",
          }),
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          // Refusals depend on modes or an open question the user can change; a recorded rejection
          // would block the retry.
          if (
            cause._tag === "OrchestratorThreadAboveModeLimitError" ||
            cause._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
            cause._tag === "OrchestratorSteerBlockedByQuestionError"
          ) {
            return yield* cause;
          }
          // Each pass over a notice still unread or unaccepted sends the same id. A recorded
          // rejection would answer them all, so one failed plan would strand the notice.
          if (
            command.commandId.startsWith(UNREAD_STEER_COMMAND_PREFIX) ||
            command.commandId.startsWith(READ_RESULT_COMMAND_PREFIX)
          ) {
            return yield* cause;
          }
          // Resolving a turn's policy refuses the same way, from inside the decision.
          const ceiling = runtimePolicyCeilingCause(cause);
          if (ceiling !== undefined) {
            const { threadId, runtimeMode, maxRuntimeMode, organization } = ceiling;
            return yield* new OrchestratorRuntimeModeAboveCeilingError({
              commandId: command.commandId,
              threadId,
              refused: "turn",
              runtimeMode,
              maxRuntimeMode,
              organization,
            });
          }
          // The steer was already accepted. Its pending message drives recovery until
          // a follow-up commits, so a failed plan must not consume its command ID.
          if (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) {
            return yield* cause;
          }
          const rejectedAt = yield* DateTime.now;
          const receipt = yield* eventSink
            .commitRejectedCommand({
              commandId: command.commandId,
              threadId: commandThreadId(command),
              commandType: command.type,
              rejectedAt,
              error:
                userFacingDispatchErrorMessage(cause) ??
                (cause instanceof Error ? cause.message : String(cause)),
            })
            .pipe(
              Effect.mapError(
                (receiptCause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: receiptCause,
                  }),
              ),
            );
          // Intake can release claimed files on a confirmed rejection. A dispatch error
          // alone can also mean we lost the result after committing the message.
          const mayHaveClaimedFiles =
            command.type === "queued-run.edit" ||
            (command.type === "message.dispatch" && command.attachments.length > 0) ||
            (command.type === "runtime-request.respond" &&
              Object.values(command.attachmentsByQuestionId ?? {}).some(
                (files) => files.length > 0,
              ));
          if (
            mayHaveClaimedFiles &&
            receipt.status === "rejected" &&
            cause._tag === "OrchestratorDispatchError"
          ) {
            return yield* new OrchestratorCommandRejectedError({
              commandId: cause.commandId,
              commandType: cause.commandType,
              cause: cause.cause,
            });
          }
          return yield* cause;
        }),
      ),
    );

    if (
      plan.events.length === 0 &&
      plan.effects.length === 0 &&
      plan.cancelUnsettledEffects === undefined &&
      cancelledTask === undefined
    ) {
      // A settle that ended nothing still records its receipt: a replayed Stop
      // effect then finds it instead of settling work that appeared since.
      const { resultSequence, inserted } = yield* Effect.gen(function* () {
        const sequence = yield* eventSink.latestSequence({ threadId: commandThreadId(command) });
        const inserted = yield* commandReceipts.insertIfAbsent({
          commandId: command.commandId,
          threadId: commandThreadId(command),
          commandType: command.type,
          acceptedAt: yield* DateTime.now,
          resultSequence: sequence,
          status: "accepted",
          error: null,
        });
        return { resultSequence: sequence, inserted };
      }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );
      if (!inserted) {
        const receipt = yield* mapDispatchError(command)(
          commandReceipts.getByCommandId(command.commandId),
        );
        if (Option.isNone(receipt)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Conflicting receipt is not a thread command receipt.",
          });
        }
        return yield* replayCommandReceipt(command, receipt.value);
      }
      return {
        sequence: resultSequence,
        storedEvents: [],
      } satisfies OrchestratorV2DispatchResult;
    }
    // A replay plans nothing, so an interrupt between the commit and its starts would strand them.
    // The starts run interruptible: one cut short hands over to its background retry.
    const pendingCrashContinuationsToCancel =
      plan.cancelUnsettledEffects?.effectTypes.includes("provider-runtime.continue") === true &&
      (command.type === "thread.stop" ||
        command.type === "run.interrupt" ||
        command.type === "message.dispatch" ||
        command.type === "queue.resume" ||
        command.type === "queued-run.start" ||
        command.type === "checkpoint.rollback" ||
        command.type === "thread.archive" ||
        command.type === "provider.switch" ||
        command.type === "thread.model-selection.set" ||
        command.type === "thread.settle" ||
        command.type === "thread.snooze")
        ? yield* Effect.forEach(
            Array.from(
              new Set(plan.cancelUnsettledEffects.threadIds ?? [commandThreadId(command)]),
            ),
            (targetThreadId) =>
              Effect.gen(function* () {
                const unsettled = (yield* effectOutbox.listUnsettledContinuations(
                  targetThreadId,
                )).find(
                  (candidate) =>
                    (candidate.status === "pending" || candidate.status === "running") &&
                    candidate.request.type === "provider-runtime.continue" &&
                    (candidate.id.startsWith("effect:crash-continuation:") ||
                      candidate.request.cause === "provider_exit"),
                );
                if (
                  unsettled === undefined ||
                  unsettled.request.type !== "provider-runtime.continue"
                ) {
                  return undefined;
                }
                const { sourceRunId } = unsettled.request;
                const { runs, providerThreads } = yield* projectionStore.getThreadRecords(
                  targetThreadId,
                  ["runs", "providerThreads"],
                );
                const run = runs.find((candidate) => candidate.id === sourceRunId);
                if (run === undefined) return undefined;
                return {
                  threadId: targetThreadId,
                  run,
                  runs,
                  providerThreads,
                  effect: unsettled,
                } as const;
              }).pipe(Effect.orElseSucceed(() => undefined)),
          ).pipe(Effect.map((items) => items.filter((item) => item !== undefined)))
        : [];
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const acceptedAt = plan.events.at(-1)?.occurredAt ?? (yield* DateTime.now);
        const committed = yield* eventSink
          .commitCommand({
            commandId: command.commandId,
            threadId: commandThreadId(command),
            commandType: command.type,
            acceptedAt,
            events:
              cancelledTask === undefined
                ? plan.events
                : [
                    ...plan.events,
                    yield* makeSystemEvent({
                      type: "subagent.updated",
                      threadId: cancelledTask.threadId,
                      nodeId: cancelledTask.id,
                      occurredAt: cancelledTask.updatedAt,
                      payload: cancelledTask,
                    }).pipe(mapDispatchError(command)),
                  ],
            effects: plan.effects,
            ...(plan.cancelUnsettledEffects === undefined
              ? {}
              : { cancelUnsettledEffects: plan.cancelUnsettledEffects }),
            ...(plan.updateDelegatedCompletionOnlyRunId === undefined
              ? {}
              : { updateDelegatedCompletionOnlyRunId: plan.updateDelegatedCompletionOnlyRunId }),
            ...(command.type === "steer.send-now" ? { updateSentNowOnly: true as const } : {}),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause,
                }),
            ),
          );

        if (committed.receipt.status === "rejected") {
          return yield* new OrchestratorCommandPreviouslyRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            detail: committed.receipt.error ?? "Previously rejected.",
          });
        }
        // A concurrent command with this id for another thread can commit first,
        // under that thread's lock; its receipt is not this command's result.
        if (committed.receipt.threadId !== commandThreadId(command)) {
          return yield* new OrchestratorCommandIdConflictError({
            commandId: command.commandId,
            commandType: command.type,
            receiptThreadId: committed.receipt.threadId,
            commandThreadId: commandThreadId(command),
          });
        }
        if (
          committed.committed &&
          committed.cancelledEffectCount > 0 &&
          pendingCrashContinuationsToCancel.length > 0
        ) {
          const cancelledOutcome =
            command.type === "thread.stop" || command.type === "run.interrupt"
              ? ("stopped" as const)
              : ("superseded" as const);
          for (const cancelled of pendingCrashContinuationsToCancel) {
            const refreshed = yield* effectOutbox
              .get(cancelled.effect.id)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(refreshed) && refreshed.value.status !== "cancelled") {
              continue;
            }
            const cancelledReq = cancelled.effect.request;
            const cancelledRecovery =
              cancelledReq.type === "provider-runtime.continue" ? cancelledReq.recovery : undefined;
            const cancelledProviderThread = cancelled.providerThreads.find(
              (candidate) => candidate.id === cancelled.run.providerThreadId,
            );
            const cancelledProvider = FeatureMetrics.providerKind(
              cancelledProviderThread?.driver ?? cancelled.run.providerInstanceId,
            );
            const cancelledKind = cancelledRecovery?.kind ?? "crash";
            yield* FeatureMetrics.count(FeatureMetrics.providerCrashContinue, {
              provider: cancelledProvider,
              outcome: cancelledOutcome,
              kind: cancelledKind,
              ...(cancelledRecovery === undefined
                ? {}
                : { attempt: recoveryAttemptBucket(cancelledRecovery.attempt) }),
              ...(cancelledRecovery?.progressBeforeFailure === undefined
                ? {}
                : { progress: cancelledRecovery.progressBeforeFailure ? "true" : "false" }),
            });
            yield* FeatureMetrics.sample(
              FeatureMetrics.providerRecoveryDuration,
              recoveryEpisodeDurationMs(cancelled.run, cancelled.runs, acceptedAt),
              {
                provider: cancelledProvider,
                kind: cancelledKind,
                outcome: cancelledOutcome,
              },
            );
            if (cancelledOutcome === "stopped") {
              yield* threadReactions.run(
                cancelled.threadId,
                recoverDelegatedTask(cancelled.threadId, { sourceRunId: cancelled.run.id }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to recover delegated task after cancelled recovery", {
                      threadId: cancelled.threadId,
                      runId: cancelled.run.id,
                      cause,
                    }),
                  ),
                ),
              );
            } else if (
              command.type !== "checkpoint.rollback" &&
              command.type !== "thread.archive" &&
              command.type !== "thread.settle"
            ) {
              yield* threadReactions.run(
                cancelled.threadId,
                threadDispatch
                  .withLock(
                    cancelled.threadId,
                    requeueUnreadSteers(cancelled.threadId, [cancelled.run.id]),
                  )
                  .pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning(
                        "Failed to requeue unread steers after cancelled recovery",
                        {
                          threadId: cancelled.threadId,
                          runId: cancelled.run.id,
                          cause,
                        },
                      ),
                    ),
                  ),
              );
            }
          }
        }
        // No run update follows a Stop that reaches a failed restart continuation before its retry.
        if (command.type === "thread.stop" || command.type === "run.interrupt") {
          for (const { event } of committed.storedEvents) {
            if (
              event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.runId !== null
            ) {
              // The provider answers outside the thread lock.
              yield* threadReactions.run(
                event.threadId,
                endRestartLoad(event.threadId, event.payload.runId),
              );
            }
          }
        }
        // What holds or ends the queue voids a pick put off for the turn-end capture.
        if (
          command.type === "thread.stop" ||
          (command.type === "run.interrupt" && command.holdQueue === true)
        ) {
          queueStartsAwaitingCapture.delete(command.threadId);
        }
        for (const { event } of committed.storedEvents) {
          if (event.type === "thread.archived" || event.type === "thread.deleted")
            queueStartsAwaitingCapture.delete(event.threadId);
          if (
            event.type === "thread.deleted" ||
            (event.type === "thread.metadata-updated" &&
              (event.payload.worktreePath !== null || command.type === "thread.workspace.move"))
          ) {
            yield* worktreeSetupTracker.clearWorkspaceFailure(event.threadId);
          }
        }
        if (command.type === "queue.resume" || command.type === "queued-run.start") {
          yield* startNextQueuedRunAfterCommit(
            command.type,
            command.threadId,
            {
              userStarted: true,
              ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
            },
            restore,
          );
        }
        if (command.type === "thread.runtime-mode.set" && runtimeModeCeiling !== undefined) {
          yield* startNextQueuedRunAfterCommit(
            "runtime-mode",
            command.threadId,
            { userStarted: false },
            restore,
          );
        }
        if (
          (command.type === "notification.delivery.accept" &&
            plan.skipDelegatedCompletionOffer !== true) ||
          // A steer restart that settled a wake can reserve the next one for its siblings.
          ((command.type === "message.dispatch" ||
            command.type === "queued-message.promote-to-steer") &&
            committed.storedEvents.some(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.completionDelivery?.state === "claimed",
            )) ||
          (command.type === "subagent.stop" &&
            committed.storedEvents.some(
              ({ event }) =>
                event.type === "subagent.updated" && event.payload.remoteChild !== undefined,
            ))
        ) {
          yield* offerDelegatedCompletionDeliveriesAfterCommit(command.threadId, restore);
        }
        if (
          command.type === "delegated_task.wake-policy" ||
          command.type === "delegated_task.remote.complete" ||
          isUnobservedAcknowledgement(command) ||
          ((command.type === "delegated_task.completion-delivery.acknowledge" ||
            command.type === "delegated_task.completion-delivery.dispose") &&
            committed.storedEvents.some(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.completionDelivery?.state === "claimed",
            ))
        ) {
          yield* offerDelegatedCompletionDeliveriesAfterCommit(command.parentThreadId, restore);
        }
        if (
          (command.type === "delegated_task.completion-delivery.acknowledge" ||
            command.type === "delegated_task.completion-delivery.dispose") &&
          plan.deferredReconcileHostRunId !== undefined
        ) {
          const deferredHostRunId = plan.deferredReconcileHostRunId;
          yield* retryAfterCommit(
            `reconcile-steer-host:${command.parentThreadId}:${deferredHostRunId}`,
            threadDispatch.withLock(
              command.parentThreadId,
              reconcileGuardedSteeredHost(command.parentThreadId, deferredHostRunId),
            ),
            { threadId: command.parentThreadId, runId: deferredHostRunId },
          );
        }

        if (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) {
          yield* startNextQueuedRunAfterCommit(
            "steer-follow-up",
            command.threadId,
            { latestRunEnded: true },
            restore,
          );
        }
        // A move that was cancelled or failed releases the queue it held.
        if (
          command.type === "thread.handoff.update" &&
          command.expected === "pending" &&
          (command.handoff === null || command.handoff.state === "failed")
        ) {
          yield* startNextQueuedRunAfterCommit(
            "handoff-cancelled",
            command.threadId,
            { latestRunEnded: true },
            restore,
          );
        }

        // A read after a push releases the wakes held for it, as does a stopped or unlinked watch. The
        // command has committed, so a failed start must not fail it: the reactor would resend the wake.
        // Like a send, it can beat the run-end reaction, so the ended run's unread steers go first.
        if (
          command.type === "thread.pull-request-watch.sync" ||
          command.type === "thread.pull-request.watch" ||
          command.type === "thread.pull-request.unlink"
        ) {
          yield* restore(
            requeueUnreadSteers(command.threadId).pipe(
              Effect.andThen(startNextQueuedRun(command.threadId, { latestRunEnded: true })),
            ),
          ).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to start the queue after a pull request watch change", {
                    threadId: command.threadId,
                    cause,
                  }),
            ),
          );
        }

        return {
          sequence: committed.receipt.resultSequence,
          storedEvents: committed.storedEvents,
          ...(committed.committed ? {} : { replayed: true as const }),
        } satisfies OrchestratorV2DispatchResult;
      }),
    );
  }, withCommandMetrics);

  // An accepted Stop must invalidate waiting retries before releasing the thread lock.
  const dispatchWithReceiptEffect: typeof dispatchCommandWithReceipt = (...args) => {
    const [command] = args;
    const dispatch = dispatchCommandWithReceipt(...args);
    if (command.type !== "thread.stop") return dispatch;
    return dispatch.pipe(
      Effect.tap((result) =>
        result.replayed ? Effect.void : worktreeSetupTracker.stopWorkspaceRetries(command.threadId),
      ),
      Effect.uninterruptible,
    );
  };

  // Follow-up intake and Stop serialize on the parent before taking the child lock.
  const withSubagentParentLock = <A, E, R>(threadId: ThreadId, dispatch: Effect.Effect<A, E, R>) =>
    appOwnedSubagentParentThreadId(threadId).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      Effect.flatMap((parentThreadId) =>
        parentThreadId === undefined ? dispatch : threadDispatch.withLock(parentThreadId, dispatch),
      ),
    );

  // dispatchCommandWithReceipt owns the dispatch span; this wrapper selects the thread locks.
  const dispatchWithReceipt = Effect.fnUntraced(function* (command: DispatchCommand) {
    // The latest stable run is the one with a checkpoint. Wait for a just-completed run's capture,
    // outside the locks its commit takes, so a fork right after a turn starts from that turn.
    if (
      (command.type === "thread.fork" || command.type === "thread.merge_back") &&
      command.sourcePoint.type === "latest_stable"
    ) {
      yield* awaitLatestRunCapture(command.sourceThreadId);
    }
    if (
      command.type === "message.dispatch" &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active")
    ) {
      yield* ensureLaunchWorktree(command);
    }
    const dispatch = threadDispatch.withLock(
      commandThreadId(command),
      dispatchWithReceiptEffect(command),
    );
    if (command.type === "thread.create" && command.importedNativeThread !== undefined) {
      // Separate app thread locks cannot serialize the check and write of a shared provider ID.
      return yield* nativeImportLocks.withLock(
        nativeImportProviderThreadId(
          command.modelSelection.instanceId,
          command.importedNativeThread.ref,
        ),
        dispatch,
      );
    }
    // A fork holds its source's lock, so a source deletion and its fork never interleave. A
    // parent's lock comes before its side chats' locks. A side chat fork from a side chat or a
    // fork onto an existing thread would invert that order; dispatch rejects both, so they skip it.
    if (command.type === "thread.fork" && command.sourceThreadId !== command.targetThreadId) {
      const source = yield* findThread(command.sourceThreadId);
      const target = yield* findThread(command.targetThreadId);
      const skipsSourceLock =
        source === null ||
        target !== null ||
        (command.sideChat === true && source.lineage.sideChat === true);
      return yield* skipsSourceLock
        ? dispatch
        : threadDispatch.withLock(command.sourceThreadId, dispatch);
    }
    if (
      command.type === "thread.delete" ||
      command.type === "thread.archive" ||
      command.type === "thread.unarchive"
    ) {
      const cascade = threadDispatch.withLock(
        command.threadId,
        (command.type === "thread.delete"
          ? liveDeletionCascadeIds(command.threadId)
          : liveSideChatIds(command.threadId)
        ).pipe(
          Effect.flatMap((cascadeIds) =>
            // reduceRight takes the first id's lock first, so ancestors lock before descendants.
            cascadeIds.reduceRight(
              (locked, cascadeId) => threadDispatch.withLock(cascadeId, locked),
              dispatchWithReceiptEffect(command, cascadeIds),
            ),
          ),
        ),
      );
      return yield* command.type === "thread.delete"
        ? threadDispatch.withDeletionLock(cascade)
        : cascade;
    }
    // Taken before the lineage read, so a message whose read yields keeps its
    // place ahead of later messages to the same thread.
    const message =
      command.type === "thread.metadata.update" ? metadataUpdateContinuation(command) : command;
    if (message?.type === "message.dispatch")
      return yield* messageIntake.withLock(
        message.threadId,
        mayStartSubagentFollowup(message)
          ? withSubagentParentLock(message.threadId, dispatch)
          : dispatch,
      );
    // Answering a message-mode question can also start a follow-up, as can a held steer whose
    // turn ended, that is sent now, that is edited into a command, or whose automatic promotion
    // is refused.
    return yield* command.type === "runtime-request.respond" ||
    command.type === "queued-run.steer-target-ended" ||
    command.type === "queued-run.start" ||
    command.type === "queued-run.edit" ||
    (command.type === "queued-message.promote-to-steer" &&
      isDeferredSteerPromotion(command.commandId))
      ? withSubagentParentLock(command.threadId, dispatch)
      : dispatch;
  });

  const interruptRunFollowingRestart: OrchestratorV2Shape["interruptRunFollowingRestart"] =
    Effect.fn("Orchestrator.interruptRunFollowingRestart")(function* (command) {
      return yield* threadDispatch.withLock(
        command.threadId,
        Effect.gen(function* () {
          const projection = yield* loadProjectionForCommand(command, ["runs"]);
          const source = projection.runs.find((run) => run.id === command.runId);
          if (source === undefined) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: `Run ${command.runId} no longer exists.`,
            });
          }
          const run = latestContinuation(projection.runs, source);
          const target = { ...command, runId: run.id };
          if (run.status === "queued") {
            const dispatch = yield* dispatchWithReceiptEffect({
              type: "queued-run.cancel",
              commandId: command.commandId,
              threadId: command.threadId,
              runId: run.id,
            });
            return { run, dispatch };
          }
          if (isActiveRun(run)) {
            if (
              projection.runs.some((other) => other.ordinal > run.ordinal && isActiveRun(other))
            ) {
              return { run };
            }
            const dispatch = yield* dispatchWithReceiptEffect(target);
            return { run, dispatch };
          }
          const owesContinuation =
            (yield* awaitsRestartContinuation(run).pipe(mapDispatchError(command))) ||
            (run.status === "failed" &&
              run.restartContinuationOfRunId !== undefined &&
              (yield* readContinuationStartRetry(command.threadId, run.id).pipe(
                mapDispatchError(command),
              )) !== undefined);
          if (!owesContinuation) return { run };
          if (run.rootNodeId === null || run.providerThreadId === null) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: `Run ${run.id} is not interruptible.`,
            });
          }
          const dispatch = yield* dispatchWithReceiptEffect(target, [], undefined, {
            thread: projection.thread,
            run,
          });
          return { run, dispatch };
        }),
      );
    });

  // The committed child state is the recovery record (recoverDelegatedTasks).
  // Waiting on a busy parent must not block the child's next reaction or steer.
  const parentUpdates = yield* KeyedLock.makeRunner<ThreadId>();
  // These run for every run update; the lineage read and the parent finalize own the spans.
  const syncDelegatedParentTask = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    options: { readonly syncRunId: RunId | undefined; readonly retry: boolean },
  ) {
    const parentThreadId = yield* appOwnedSubagentParentThreadId(childThreadId);
    if (parentThreadId === undefined) return;
    const finalize = finalizeAppOwnedSubagent(
      childThreadId,
      options.syncRunId === undefined ? undefined : { syncRunId: options.syncRunId },
    );
    yield* threadDispatch.withLock(
      parentThreadId,
      // A failed attempt may have committed the result before offering its wake.
      options.retry
        ? offerChildTaskDeliveries(parentThreadId, childThreadId).pipe(Effect.andThen(finalize))
        : finalize,
    );
  });
  // The thread that sent a steer was told "steered" and moved on, so it hears when the run ended
  // without confirming it read the steer. Ids derive from the message, so a repeated reaction
  // sends one notice.
  const notifyDroppedSteerSenders = Effect.fn("Orchestrator.notifyDroppedSteerSenders")(function* (
    threadId: ThreadId,
    run: Pick<OrchestrationV2Run, "id" | "status">,
  ) {
    if (run.status === "rolled_back") return;
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["cancelled"],
      turnItemRunIds: [run.id],
    });
    const dropped = turnItems.flatMap((item) =>
      item.type === "user_message" &&
      (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
        ? [item.messageId]
        : [],
    );
    if (dropped.length === 0) return;
    const reason =
      run.status === "interrupted"
        ? "Stop ended its turn before the agent confirmed reading it"
        : run.status === "failed"
          ? "its turn failed before the agent confirmed reading it"
          : run.status === "cancelled"
            ? "its turn was cancelled before the agent confirmed reading it"
            : "its turn ended before the agent confirmed reading it";
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageIds: dropped,
    });
    for (const message of messages) {
      const senderThreadId = message.senderThreadId;
      if (senderThreadId === undefined || senderThreadId === threadId) continue;
      const sender = yield* projectionStore.getThreadShell(senderThreadId);
      if (sender === null || sender.archivedAt !== null) continue;
      const key = `${threadId}:${message.id}`;
      yield* dispatchWithReceipt({
        type: "message.dispatch",
        commandId: CommandId.make(`server:dropped-steer:${key}`),
        threadId: senderThreadId,
        messageId: MessageId.make(`message:dropped-steer:${key}`),
        text: `Your steer to thread ${threadId} may not have been delivered: ${reason}, though the agent may already have acted on it. Read that thread with oni.threads.read before you send it again with oni.threads.send: "${message.text}"`,
        notification: {
          source: { kind: "system" },
          outcome: "unknown",
          summary: "Steer delivery not confirmed",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }
  });
  // Only these reactions tell a parent about its child before a restart; a dropped one leaves its task running.
  const updateDelegatedParentTask = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    syncRunId?: RunId,
  ) {
    const context = {
      threadId: childThreadId,
      ...(syncRunId === undefined ? {} : { runId: syncRunId }),
    };
    yield* syncDelegatedParentTask(childThreadId, { syncRunId, retry: false }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Retrying a delegated task update for its parent", {
          ...context,
          cause,
        }).pipe(
          Effect.andThen(
            retryAfterCommit(
              // A run's own key: an update without one cannot sync that run's status.
              `task:${childThreadId}:${syncRunId ?? ""}`,
              syncDelegatedParentTask(childThreadId, { syncRunId, retry: true }),
              context,
            ),
          ),
        ),
      ),
    );
  });
  // One thread's reactions run in event order; a reaction waiting on one thread's lock must
  // not hold up another thread's.
  const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();

  // A capture that gives up writes no run update, so what waits for it goes on from here.
  const captureWatches = yield* FiberMap.make<RunId>();
  const reactOnceCaptureGivesUp = (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ): Effect.Effect<void> => {
    const effectId = RunExecutionService.checkpointCaptureEffectId(run.id, run.activeAttemptId);
    return effectOutbox.awaitSettled(effectId).pipe(
      Effect.andThen(effectOutbox.get(effectId)),
      Effect.flatMap((effect) =>
        Option.exists(effect, ({ status }) => status === "failed")
          ? threadReactions.run(threadId, reactToRunUpdate(threadId, run, true))
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to watch a run's checkpoint capture", {
          threadId,
          runId: run.id,
          cause,
        }),
      ),
      FiberMap.run(captureWatches, run.id, { onlyIfMissing: true }),
      Effect.asVoid,
    );
  };

  const handleRunUpdate = (stored: OrchestrationV2StoredEvent) =>
    stored.event.type === "run.updated"
      ? reactToRunUpdate(stored.event.threadId, stored.event.payload)
      : Effect.void;

  const recordedRecoveredRunIds = new Set<RunId>();
  const recordedPoolOutcomeRuns = new Set<RunId>();
  const recordRecoveryCompleted = Effect.fn("Orchestrator.recordRecoveryCompleted")(
    function* (threadId: ThreadId, run: OrchestrationV2Run) {
      if (run.status !== "completed" || run.restartContinuationOfRunId === undefined) return;
      if (recordedRecoveredRunIds.has(run.id)) return;
      const sourceRunId = run.restartContinuationOfRunId;
      const crashEffect = yield* effectOutbox.get(`effect:crash-continuation:${sourceRunId}`);
      const matchedEffect = Option.isSome(crashEffect)
        ? crashEffect
        : yield* effectOutbox.get(`effect:restart-continuation:${sourceRunId}`);
      if (Option.isNone(matchedEffect)) return;
      const request = matchedEffect.value.request;
      if (
        request.type !== "provider-runtime.continue" ||
        (Option.isNone(crashEffect) &&
          !(request.cause === "provider_exit" && request.recovery !== undefined))
      ) {
        return;
      }
      if (recordedRecoveredRunIds.size >= 4096) recordedRecoveredRunIds.clear();
      recordedRecoveredRunIds.add(run.id);
      const { runs, providerThreads } = yield* projectionStore.getThreadRecords(threadId, [
        "runs",
        "providerThreads",
      ]);
      const providerThread = providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      const provider = FeatureMetrics.providerKind(
        providerThread?.driver ?? run.providerInstanceId,
      );
      const kind = request.recovery?.kind ?? "crash";
      const attempt = request.recovery?.attempt;
      const progress = request.recovery?.progressBeforeFailure;
      const completedAt = run.completedAt ?? (yield* DateTime.now);
      yield* FeatureMetrics.count(FeatureMetrics.providerCrashContinue, {
        provider,
        outcome: "recovered",
        kind,
        ...(attempt === undefined ? {} : { attempt: recoveryAttemptBucket(attempt) }),
        ...(progress === undefined ? {} : { progress: progress ? "true" : "false" }),
      });
      yield* FeatureMetrics.sample(
        FeatureMetrics.providerRecoveryDuration,
        recoveryEpisodeDurationMs(run, runs, completedAt),
        {
          provider,
          kind,
          outcome: "recovered",
        },
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to record recovery completion metrics", { cause }),
    ),
  );

  const reactToRunUpdate: (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    afterCaptureFailure?: boolean,
  ) => Effect.Effect<void> = Effect.fn("Orchestrator.handleRunUpdate")(
    function* (threadId: ThreadId, run: OrchestrationV2Run, afterCaptureFailure = false) {
      const terminal = delegatedTaskTerminalStatus(run.status) !== null;
      if (terminal) {
        checkedSteers.delete(threadId);
        // Feed terminal outcome into PoolHealthTracker BEFORE releasing bound reservations/canaries
        // and BEFORE failover target selection runs. Deduplicate per runId so subsequent checkpoint
        // updates on the same terminal run never double-count strikes or re-release canaries.
        if (Option.isSome(poolRouterOption) && !recordedPoolOutcomeRuns.has(run.id)) {
          recordedPoolOutcomeRuns.add(run.id);
          if (recordedPoolOutcomeRuns.size > 4096) {
            const oldest = recordedPoolOutcomeRuns.values().next().value;
            if (oldest !== undefined) recordedPoolOutcomeRuns.delete(oldest);
          }
          const poolRouter = poolRouterOption.value;
          if (run.status === "completed") {
            yield* poolRouter
              .recordFirstOutput({
                instanceId: run.providerInstanceId,
                model: run.modelSelection.model,
                runId: run.id,
                runStartedAtMs:
                  run.startedAt !== null
                    ? DateTime.toEpochMillis(run.startedAt)
                    : DateTime.toEpochMillis(run.requestedAt),
              })
              .pipe(Effect.ignore);
          } else if (run.status === "failed") {
            const failureItems = yield* projectionStore
              .getThreadRecords(threadId, ["turnItems"], {
                turnItemTypes: ["error"],
                turnItemRunIds: [run.id],
              })
              .pipe(Effect.orElseSucceed(() => null));
            const failure =
              failureItems === null ? null : latestRootProviderFailure(run, failureItems.turnItems);
            const failureSignal = classifyPoolFailureSignal(failure);
            if (failureSignal !== null) {
              const resetAtMs =
                failure?.resetAt != null && Number.isFinite(Date.parse(failure.resetAt))
                  ? Date.parse(failure.resetAt)
                  : null;
              const activeCounts = yield* projectionStore
                .countActiveRunsByProviderInstance()
                .pipe(Effect.orElseSucceed(() => undefined));
              yield* poolRouter
                .recordFailure({
                  instanceId: run.providerInstanceId,
                  model: run.modelSelection.model,
                  kind: failureSignal,
                  resetAtMs,
                  activeRuns: activeCounts?.get(run.providerInstanceId),
                  runId: run.id,
                })
                .pipe(Effect.ignore);
            }
          }
          yield* poolRouter.releaseReservationsForRun(run.id).pipe(Effect.ignore);
        }
      }
      const captureAwaited = yield* awaitsCheckpointCapture(run);
      if (run.status === "completed" && run.restartContinuationOfRunId !== undefined) {
        yield* recordRecoveryCompleted(threadId, run);
      }
      if (run.status === "completed" && run.checkpointId === null && !captureAwaited) {
        yield* eventSink.recordRunOutcome(run);
      }
      // Take parent and child locks sequentially, never nested: delegation holds the parent
      // while writing child events, so nesting parent inside child would invert the order.
      // The keyed semaphores are neither reentrant nor deadlock-aware.
      if (terminal && !captureAwaited) {
        if (run.restartContinuationOfRunId !== undefined) {
          // Before the parent hears of the failure: a pending continuation keeps the task open.
          const retries =
            run.status === "failed" &&
            (yield* threadDispatch
              .withLock(threadId, retryContinuationStart(threadId, run.id))
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to schedule a restart continuation retry", {
                    threadId,
                    runId: run.id,
                    cause,
                  }).pipe(Effect.as(false)),
                ),
              ));
          // The retry takes over what the run's load kept running.
          if (!retries) yield* endRestartLoad(threadId, run.id);
        }
        // A failed run queues no checkpoint capture, whose effect would retry this.
        yield* threadDispatch
          .withLock(
            threadId,
            finalizeDelegatedCompletionDelivery(threadId, run.id).pipe(
              Effect.andThen(acceptReadResults(threadId, [run.id])),
              Effect.andThen(reopenUnreadDelegatedSteers(threadId, run.id)),
              Effect.andThen(reconcileEmptiedSteeredDeliveries(threadId, run.id)),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Retrying a delegated completion delivery's settlement", {
                threadId,
                runId: run.id,
                cause,
              }).pipe(
                Effect.andThen(
                  retryAfterCommit(
                    `settle:${threadId}:${run.id}`,
                    threadDispatch.withLock(
                      threadId,
                      retryDelegatedCompletionDeliverySettlement(threadId, run.id),
                    ),
                    { threadId, runId: run.id },
                  ),
                ),
              ),
            ),
          );
        yield* threadDispatch.withLock(threadId, retitleVoiceThread(threadId, run)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to retitle a voice thread", {
              threadId,
              runId: run.id,
              cause,
            }),
          ),
        );
        yield* threadDispatch
          .withLock(
            threadId,
            (run.status === "completed"
              ? releaseUnattendedHolds(threadId, run.id)
              : Effect.void
            ).pipe(
              Effect.andThen(
                requeueUnreadSteers(threadId, [run.id]).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to read unread steers", { threadId, cause }),
                  ),
                ),
              ),
              Effect.andThen(
                Effect.gen(function* () {
                  if (afterCaptureFailure) {
                    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
                      runStatuses: ["preparing", "starting", "running", "waiting"],
                      includeLatestExecutedRun: true,
                    });
                    if (latestStartedRun(runs)?.id !== run.id) return;
                  }
                  yield* startNextQueuedRunAfterCommit("run-ended", threadId, {
                    endedRunId: run.id,
                    ...(run.status === "failed" ? { failedRunId: run.id } : {}),
                  });
                }),
              ),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to start the next queued V2 run", { threadId, cause }),
            ),
          );
        // Outside this thread's lock: the notice takes the sender's.
        yield* notifyDroppedSteerSenders(threadId, run).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to tell a sender its steer was dropped", { threadId, cause }),
          ),
        );
      }
      yield* parentUpdates.run(threadId, updateDelegatedParentTask(threadId, run.id));
      if (captureAwaited) yield* reactOnceCaptureGivesUp(threadId, run);
    },
    (effect, threadId, run) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to react to V2 run update", {
            threadId,
            runId: run.id,
            cause,
          }),
        ),
      ),
  );

  // Projections already contain historical terminals; replaying them delays startup queue promotion with database size.
  const terminalEventsAfterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
  const reactsToRunUpdate = (stored: OrchestrationV2StoredEvent) =>
    stored.event.type === "run.updated" &&
    (!String(stored.commandId).startsWith("command:runtime-reconcile:") ||
      (stored.event.payload.delegatedTaskId !== undefined &&
        stored.event.payload.status === "queued" &&
        stored.event.payload.queueHeld === true)) &&
    ((stored.event.payload.delegatedTaskId !== undefined &&
      (stored.event.payload.status === "queued" ||
        stored.event.payload.status === "starting" ||
        stored.event.payload.status === "waiting")) ||
      stored.event.payload.status === "completed" ||
      stored.event.payload.status === "interrupted" ||
      stored.event.payload.status === "failed" ||
      stored.event.payload.status === "cancelled" ||
      stored.event.payload.status === "rolled_back");
  const endsSteerTarget = (stored: OrchestrationV2StoredEvent) =>
    stored.event.type === "run.updated" &&
    (stored.event.payload.status === "waiting" ||
      delegatedTaskTerminalStatus(stored.event.payload.status) !== null);

  // A Resume put off behind a held steer starts once that steer is no longer held, whichever
  // command released it.
  const startQueueAwaitingSteer = (threadId: ThreadId) =>
    threadDispatch.withLock(
      threadId,
      Effect.gen(function* () {
        const start = queueStartsAwaitingSteer.get(threadId);
        if (start === undefined) return;
        const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        if (runs.some((run) => run.id === start.runId && run.steerWhenReadyRunId !== undefined))
          return;
        queueStartsAwaitingSteer.delete(threadId);
        yield* startNextQueuedRun(threadId, start.options);
      }),
    );

  // A held steer whose turn is over is an ordinary queued message from then on.
  const releaseOrphanedSteers = Effect.fn("Orchestrator.releaseOrphanedSteers")(
    function* (threadId: ThreadId, signal: number) {
      // Read under the thread's lock, so a promote still writing its mark for a turn that
      // just ended is seen.
      const { runs } = yield* threadDispatch.withLock(
        threadId,
        projectionStore.getThreadRecords(threadId, ["runs"], {
          runStatuses: ["queued", "preparing", "starting", "running"],
        }),
      );
      const live = new Set(runs.filter(isLiveRun).map((run) => run.id));
      for (const run of runs) {
        if (run.steerWhenReadyRunId === undefined || live.has(run.steerWhenReadyRunId)) continue;
        yield* dispatchWithReceipt({
          type: "queued-run.steer-target-ended",
          // A run can wait for one turn after another, and a rejected release must not block the next.
          commandId: CommandId.make(`command:steer-target-ended:${run.id}:${signal}`),
          threadId,
          runId: run.id,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to release a held steer", {
              threadId,
              runId: run.id,
              cause,
            }),
          ),
        );
      }
      // After the releases: a start can be put off while a release waits for the lock.
      yield* startQueueAwaitingSteer(threadId);
    },
    Effect.catchCause((cause) => Effect.logWarning("Failed to release held steers", { cause })),
  );

  // A turn that ended just before the last shutdown, or that recovery returned to the queue,
  // left its held steers unreleased. Startup runs this after recovery.
  const releaseSteersLeftByShutdown = Effect.gen(function* () {
    const signal = yield* eventSink.latestSequence();
    const threadIds = yield* projectionStore.getRecoveryThreadIds("queued-runs");
    yield* Effect.forEach(
      threadIds,
      (threadId) => threadReactions.run(threadId, releaseOrphanedSteers(threadId, signal)),
      { discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to release held steers at startup", { cause }),
    ),
  );

  // Filter run updates before buffering so blocked queue promotion does not retain unrelated tool bodies.
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" })
    .pipe(
      Stream.filter((stored) => reactsToRunUpdate(stored) || endsSteerTarget(stored)),
      Stream.runForEach((stored) =>
        threadReactions.run(
          stored.event.threadId,
          Effect.gen(function* () {
            // Released first: the queue may start the steer's run next, and a started run's
            // snapshot would drop a follow-up task bound to it afterwards.
            if (endsSteerTarget(stored)) {
              yield* releaseOrphanedSteers(stored.event.threadId, stored.sequence);
            }
            if (reactsToRunUpdate(stored)) yield* handleRunUpdate(stored);
          }),
        ),
      ),
      withoutParentSpan,
      Effect.forkScoped,
    );

  // A deferred steer waits for its run's provider turn to run and for a compaction to complete.
  const deliverDeferredSteers = Effect.fn("Orchestrator.deliverDeferredSteers")(
    function* (stored: OrchestrationV2StoredEvent) {
      const { event } = stored;
      if (event.type !== "provider-turn.updated" && event.type !== "turn-item.updated") return;
      const threadId = event.threadId;
      // An earlier check may have finished while this update waited for the reaction lane.
      if (
        event.type === "provider-turn.updated" &&
        checkedSteers.get(threadId) === event.payload.runAttemptId
      ) {
        return;
      }
      // Read the queue and cache an empty result under the thread lock so a concurrent steer
      // invalidation cannot race with caching; release before dispatchWithReceipt (which may
      // lock the parent thread first).
      const ready = yield* threadDispatch.withLock(
        threadId,
        Effect.gen(function* () {
          if (
            event.type === "provider-turn.updated" &&
            checkedSteers.get(threadId) === event.payload.runAttemptId
          ) {
            return undefined;
          }
          // A thread with no projection, like a nested subagent's, has no queued messages.
          const projection = yield* projectionStore
            .getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued", "running"],
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () => Effect.succeed({ runs: [] }),
              }),
            );
          const run = projection.runs.find(
            (candidate) =>
              candidate.status === "running" &&
              (event.type === "provider-turn.updated"
                ? candidate.activeAttemptId === event.payload.runAttemptId
                : candidate.id === event.payload.runId),
          );
          if (run === undefined) return undefined;
          const pending = projection.runs
            .filter((queued) => queued.status === "queued" && queued.steerWhenReadyRunId === run.id)
            .toSorted(
              (left, right) =>
                (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
            );
          if (pending.length === 0) {
            if (event.type === "provider-turn.updated" && event.payload.runAttemptId !== null) {
              checkedSteers.set(threadId, event.payload.runAttemptId);
            }
            return undefined;
          }
          return { run, pending };
        }),
      );
      if (ready === undefined) return;
      const { run, pending } = ready;
      // A promote into a stopping turn is rejected; skipped here, it leaves no receipt per report.
      if (yield* projectionStore.hasRunInterruptRequest(threadId, run.id)) return;
      const records = yield* projectionStore.getThreadRecords(
        threadId,
        ["providerThreads", "providerSessions", "providerTurns"],
        {
          // A dispatcher thread also owns the provider threads of every task it ever ran.
          providerThreadIds: run.providerThreadId === null ? [] : [run.providerThreadId],
          ...(run.activeAttemptId === null
            ? {}
            : { providerTurnAttemptIds: [run.activeAttemptId] }),
        },
      );
      // These reads only filter: the promote decides again under its locks, and skipping here
      // saves a command per running report.
      if (
        !records.providerTurns.some(
          (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "running",
        ) ||
        (yield* compactionHoldsSteer(records, run, true))
      )
        return;
      for (const queued of pending) {
        yield* dispatchWithReceipt({
          type: "queued-message.promote-to-steer",
          // A promote can hold the steer again, so every signal dispatches its own command.
          commandId: CommandId.make(
            `command:deferred-steer:${queued.id}:${run.id}:${stored.sequence}`,
          ),
          threadId,
          queuedRunId: queued.id,
          targetRunId: run.id,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to deliver a deferred steer", {
              threadId,
              runId: queued.id,
              cause,
            }),
          ),
        );
      }
      yield* startQueueAwaitingSteer(threadId);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to deliver deferred steering", { cause }),
    ),
    (effect, stored) => threadReactions.run(stored.event.threadId, effect),
  );

  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-turn.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "provider-turn.updated" &&
          stored.event.payload.status === "running" &&
          checkedSteers.get(stored.event.threadId) !== stored.event.payload.runAttemptId,
      ),
      Stream.runForEach(deliverDeferredSteers),
      withoutParentSpan,
      Effect.forkScoped,
    );

  // A provider that only queues a steer reports the read later, and a delegated result steered
  // that way is delivered only then. Until it is, the run's end queues the result again.
  const acceptReadDelivery = Effect.fn("Orchestrator.acceptReadDelivery")(
    function* (stored: OrchestrationV2StoredEvent) {
      const { event } = stored;
      if (event.type !== "turn-item.updated" || event.payload.runId === null) return;
      yield* acceptReadResults(event.threadId, [event.payload.runId]);
    },
    (effect, stored) => threadDispatch.withLock(stored.event.threadId, effect),
    (effect, stored) =>
      effect.pipe(
        Effect.catchCause((cause) => {
          const runId =
            stored.event.type === "turn-item.updated" ? stored.event.payload.runId : null;
          const threadId = stored.event.threadId;
          return Effect.logWarning("Retrying acceptance of a delegated result the agent read", {
            threadId,
            runId,
            cause,
          }).pipe(
            Effect.andThen(
              runId === null
                ? Effect.void
                : retryAfterCommit(
                    `accept-read:${threadId}:${runId}`,
                    threadDispatch.withLock(
                      threadId,
                      acceptReadResults(threadId, [runId]).pipe(Effect.asVoid),
                    ),
                    { threadId, runId },
                  ),
            ),
          );
        }),
      ),
    (effect, stored) => threadReactions.run(stored.event.threadId, effect),
  );
  // Only a provider's `steer.updated` carries a driver; the orchestrator's own item writes do not.
  const confirmsSteerRead = (stored: OrchestrationV2StoredEvent) =>
    stored.event.type === "turn-item.updated" &&
    stored.event.payload.type === "notification" &&
    stored.event.payload.status === "completed" &&
    stored.event.driver !== undefined;

  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "turn-item.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          confirmsSteerRead(stored) ||
          (stored.event.type === "turn-item.updated" &&
            stored.event.payload.type === "compaction" &&
            stored.event.payload.status === "completed"),
      ),
      Stream.runForEach((stored) =>
        confirmsSteerRead(stored) ? acceptReadDelivery(stored) : deliverDeferredSteers(stored),
      ),
      withoutParentSpan,
      Effect.forkScoped,
    );

  // A child whose run ends while its background tasks or its own subagents still run has no
  // result yet. When that work settles there is no run update to finalize it, so these events
  // do it. A roster counts when a task seen holding leaves it, since that may be one follow-up's.
  const holdingTaskIdsByProviderThread = new Map<string, ReadonlySet<string>>();
  const settlesChildWork = (stored: OrchestrationV2StoredEvent) => {
    const { event } = stored;
    if (event.type === "subagent.updated")
      return !isOrchestrationV2WorkActive(event.payload.status);
    // A background script that ended with no wake starts no run, so nothing else updates the parent.
    if (event.type === "turn-item.updated")
      return (
        codeExecIdOfTurnItem(event.payload) !== undefined &&
        !isOrchestrationV2WorkActive(event.payload.status)
      );
    if (event.type !== "provider-thread.updated") return false;
    const holding = new Set(
      (event.payload.pendingBackgroundTasks ?? [])
        .filter((task) => backgroundWorkHoldsCompletion([task]))
        .map((task) => task.taskId),
    );
    const previous = holdingTaskIdsByProviderThread.get(event.payload.id);
    if (holding.size > 0) holdingTaskIdsByProviderThread.set(event.payload.id, holding);
    else holdingTaskIdsByProviderThread.delete(event.payload.id);
    return previous !== undefined && [...previous].some((taskId) => !holding.has(taskId));
  };
  yield* Stream.mergeAll(
    [
      eventSink.stream({
        afterSequence: terminalEventsAfterSequence,
        eventType: "provider-thread.updated",
      }),
      eventSink.stream({
        afterSequence: terminalEventsAfterSequence,
        eventType: "subagent.updated",
      }),
      eventSink.stream({
        afterSequence: terminalEventsAfterSequence,
        eventType: "turn-item.updated",
      }),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Stream.filter(settlesChildWork),
    Stream.runForEach(({ event: { threadId } }) =>
      // Let the child's terminal reaction requeue unread steers before reporting its result.
      threadReactions.run(
        threadId,
        parentUpdates.run(threadId, updateDelegatedParentTask(threadId)),
      ),
    ),
    withoutParentSpan,
    Effect.forkScoped,
  );

  // Release any Unproven single-canary gate on FIRST model output (assistant text or reasoning)
  // so recovered Burn First accounts flip `unproven -> open` in ~1-2s instead of waiting for end-of-run.
  if (Option.isSome(poolRouterOption)) {
    const poolRouter = poolRouterOption.value;
    const firstOutputSeenRuns = new Set<RunId>();
    yield* eventSink
      .stream({
        afterSequence: terminalEventsAfterSequence,
        eventType: "turn-item.updated",
      })
      .pipe(
        Stream.filter((stored) => {
          if (stored.event.type !== "turn-item.updated") return false;
          const item = stored.event.payload;
          if (item.runId === null || firstOutputSeenRuns.has(item.runId)) return false;
          return (
            (item.type === "assistant_message" && item.text.length > 0) ||
            (item.type === "reasoning" && item.text.length > 0)
          );
        }),
        Stream.runForEach((stored) =>
          Effect.gen(function* () {
            if (stored.event.type !== "turn-item.updated") return;
            const item = stored.event.payload;
            if (item.runId === null) return;
            firstOutputSeenRuns.add(item.runId);
            if (firstOutputSeenRuns.size > 512) {
              const oldest = firstOutputSeenRuns.values().next().value;
              if (oldest !== undefined) firstOutputSeenRuns.delete(oldest);
            }
            const run = yield* projectionStore
              .getRun(stored.event.threadId, item.runId)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (run === undefined) return;
            yield* poolRouter
              .recordFirstOutput({
                instanceId: run.providerInstanceId,
                model: run.modelSelection.model,
                runId: run.id,
                runStartedAtMs:
                  run.startedAt !== null
                    ? DateTime.toEpochMillis(run.startedAt)
                    : DateTime.toEpochMillis(run.requestedAt),
              })
              .pipe(Effect.ignore);
          }),
        ),
        withoutParentSpan,
        Effect.forkScoped,
      );
  }

  const recoverDelegatedTasks = Effect.gen(function* () {
    // No live run update is left to watch a capture that outlived the last process.
    yield* effectOutbox.unsettledCaptures.pipe(
      Effect.flatMap(
        Effect.forEach(
          ({ threadId, runId }) =>
            Effect.gen(function* () {
              const run = yield* projectionStore.getRun(threadId, runId);
              if (run !== undefined && (yield* awaitsCheckpointCapture(run)))
                yield* reactOnceCaptureGivesUp(threadId, run);
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Failed to watch a recovered run's checkpoint capture", {
                  threadId,
                  runId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to inspect unsettled checkpoint captures", { cause }),
      ),
    );
    // Reopen accepted unread delegated steers before requeueUnreadSteers runs so pending
    // accepted steers are not cancelled without resetting their tasks.
    const unreadDelegatedSteerHosts =
      projectionStore.getUnreadDelegatedSteerHostRuns !== undefined
        ? yield* projectionStore.getUnreadDelegatedSteerHostRuns().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to inspect unread delegated steers during recovery", {
                cause,
              }).pipe(
                Effect.as(
                  [] as ReadonlyArray<{ readonly threadId: ThreadId; readonly runId: RunId }>,
                ),
              ),
            ),
          )
        : [];
    const unreadDelegatedSteersByThread = new Map<ThreadId, Array<RunId>>();
    for (const host of unreadDelegatedSteerHosts) {
      const existing = unreadDelegatedSteersByThread.get(host.threadId);
      if (existing === undefined) unreadDelegatedSteersByThread.set(host.threadId, [host.runId]);
      else existing.push(host.runId);
    }
    yield* Effect.annotateCurrentSpan(
      "recovery.unreadDelegatedSteerThreads",
      unreadDelegatedSteersByThread.size,
    );
    yield* Effect.forEach(
      unreadDelegatedSteersByThread.entries(),
      ([threadId, runIds]) =>
        threadDispatch
          .withLock(
            threadId,
            Effect.gen(function* () {
              const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
                runIds,
              });
              const terminalRunIds = (yield* Effect.filter(
                runs.filter((run) => delegatedTaskTerminalStatus(run.status) !== null),
                (run) => Effect.map(awaitsCheckpointCapture(run), (awaits) => !awaits),
              )).map((run) => run.id);
              for (const runId of terminalRunIds) {
                yield* reopenUnreadDelegatedSteers(threadId, runId);
              }
            }),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to reopen unread delegated steers during recovery", {
                threadId,
                cause,
              }),
            ),
          ),
      { discard: true },
    );
    // Settle unread steers before subagent-results and delegated-completions: Stop can discard
    // one without another run update to notify the parent, and a result requeued held after a
    // Stop must not start unheld.
    yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch.withLock(threadId, requeueUnreadSteers(threadId)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to requeue an unread steer during recovery", {
                  threadId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect unread steers during recovery", { cause }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("subagent-results").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.subagentResultThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            Effect.gen(function* () {
              const thread = yield* projectionStore.getThreadShell(threadId);
              const parentThreadId = thread?.lineage.parentThreadId;
              if (parentThreadId === undefined || parentThreadId === null) return;
              yield* threadDispatch.withLock(parentThreadId, finalizeAppOwnedSubagent(threadId));
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to recover terminal app-owned subagent", {
                  childThreadId: threadId,
                  cause,
                }),
              ),
            ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect app-owned subagents during recovery", {
          cause,
        }),
      ),
    );
    const recoverThreadDelegatedCompletions = Effect.fnUntraced(function* (threadId: ThreadId) {
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      // Only the current delivery's run can settle its cohort; revisiting historical delivery runs repeatedly reloads the thread.
      const openDeliveryMessageIds = new Set(
        projection.runs.flatMap((run) =>
          run.delegatedCompletion?.delivery == null
            ? []
            : [run.delegatedCompletion.delivery.messageId],
        ),
      );
      const terminalDeliveryRunIds = (yield* Effect.filter(
        projection.runs.filter(
          (run) =>
            delegatedTaskTerminalStatus(run.status) !== null &&
            openDeliveryMessageIds.has(run.userMessageId),
        ),
        (run) => Effect.map(awaitsCheckpointCapture(run), (awaits) => !awaits),
      )).map((run) => run.id);
      for (const runId of terminalDeliveryRunIds) {
        yield* finalizeDelegatedCompletionDelivery(threadId, runId);
      }
      const openDeliveryMessages =
        openDeliveryMessageIds.size === 0
          ? []
          : (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
              messageIds: [...openDeliveryMessageIds],
            })).messages;
      const allSteeredHostRunIds = [
        ...new Set(
          openDeliveryMessages.flatMap((message) => {
            if (message.runId === null) return [];
            const host = projection.runs.find((run) => run.id === message.runId);
            return host !== undefined && host.userMessageId !== message.id ? [host.id] : [];
          }),
        ),
      ];
      // Accept any steered wake the agent already read before reopening unread ones or
      // offering deliveries — including emptied deliveries whose tasks were acknowledged.
      const acceptedRead = yield* acceptReadResults(threadId, allSteeredHostRunIds);
      const steeredHostRunIds = new Set(
        allSteeredHostRunIds.filter((hostRunId) => {
          const host = projection.runs.find((run) => run.id === hostRunId);
          return host !== undefined && delegatedTaskTerminalStatus(host.status) !== null;
        }),
      );
      const settledSteeredHostRunIds = yield* Effect.filter([...steeredHostRunIds], (hostRunId) => {
        const host = projection.runs.find((run) => run.id === hostRunId);
        return host === undefined
          ? Effect.succeed(false)
          : Effect.map(awaitsCheckpointCapture(host), (awaits) => !awaits);
      });
      for (const hostRunId of settledSteeredHostRunIds) {
        yield* reopenUnreadDelegatedSteers(threadId, hostRunId);
        yield* reconcileEmptiedSteeredDeliveries(threadId, hostRunId);
      }
      const reconciledRunIds = yield* reconcileOrphanedPendingTasks(threadId);
      const refreshed =
        terminalDeliveryRunIds.length === 0 &&
        settledSteeredHostRunIds.length === 0 &&
        !acceptedRead &&
        reconciledRunIds.size === 0
          ? projection
          : yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      yield* offerEachDelegatedCompletionDelivery(
        threadId,
        refreshed.runs.flatMap((run) =>
          run.delegatedCompletion?.delivery !== null &&
          run.delegatedCompletion !== undefined &&
          !reconciledRunIds.has(run.id)
            ? [run.id]
            : [],
        ),
      );
    });
    yield* projectionStore.getRecoveryThreadIds("delegated-completions").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.delegatedCompletionThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch.withLock(threadId, recoverThreadDelegatedCompletions(threadId)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to recover delegated completion delivery", {
                  threadId,
                  cause,
                }).pipe(
                  Effect.andThen(
                    retryAfterCommit(
                      `recover-delegated-completions:${threadId}`,
                      threadDispatch.withLock(
                        threadId,
                        recoverThreadDelegatedCompletions(threadId),
                      ),
                      { threadId },
                    ),
                  ),
                ),
              ),
            ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect delegated completion delivery during recovery", {
          cause,
        }),
      ),
    );
  });

  const delegatedTaskResultPending = Effect.fn("Orchestrator.delegatedTaskResultPending")(
    function* (childThreadId: ThreadId, taskId?: NodeId) {
      const child = yield* holdRunAwaitingCapture(
        yield* projectionStore.getThreadRecords(
          childThreadId,
          [
            "runs",
            "messages",
            "subagents",
            "providerThreads",
            "providerTurns",
            "attempts",
            "turnItems",
          ],
          {
            messageRoles: ["user"],
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
          },
        ),
      );
      if (taskId !== undefined) {
        const runs = delegatedTaskRuns(child, taskId);
        const run = delegatedTaskResultRun(runs);
        if (
          run === undefined ||
          delegatedTaskTerminalStatus(run.status) === null ||
          delegatedTaskAwaitsWork(runs, child)
        )
          return true;
        return yield* childAwaitsFollowUp(child, runs, run);
      }
      const progress = delegatedTaskProgress(child);
      if (progress.state !== "result_available") return true;
      if (progress.resultRun === undefined) return false;
      return yield* childAwaitsFollowUp(child, child.runs, progress.resultRun);
    },
    (effect, childThreadId, _taskId?) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      ),
  );

  const recoverDelegatedTask = Effect.fn("Orchestrator.recoverDelegatedTask")(
    function* (
      threadId: ThreadId,
      options?: {
        readonly sourceRunId?: RunId;
        readonly completedRunId?: RunId;
        readonly settledSteer?: {
          readonly messageId: MessageId;
          readonly providerTurnId: ProviderTurnId;
        };
      },
    ) {
      const completedRunId = options?.completedRunId;
      if (completedRunId !== undefined) {
        yield* threadDispatch.withLock(
          threadId,
          retryDelegatedCompletionDeliverySettlement(threadId, completedRunId),
        );
      }
      const settledSteer = options?.settledSteer;
      if (settledSteer !== undefined) {
        const reconcileSettledSteer = Effect.gen(function* () {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["messages", "attempts", "providerTurns"],
            {
              messageIds: [settledSteer.messageId],
              providerTurnIds: [settledSteer.providerTurnId],
            },
          );
          const message = projection.messages.find((item) => item.id === settledSteer.messageId);
          if (message?.delegatedCompletion === undefined) return;
          const turn = projection.providerTurns.find(
            (item) => item.id === settledSteer.providerTurnId,
          );
          const attempt = projection.attempts.find((item) => item.id === turn?.runAttemptId);
          const hostRunId = attempt?.runId ?? message.runId;
          if (hostRunId === null) return;
          yield* reconcileGuardedSteeredHost(threadId, hostRunId);
        });
        yield* threadDispatch.withLock(threadId, reconcileSettledSteer).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning(
                "Retrying emptied steered delivery reconciliation after steer settled",
                {
                  threadId,
                  messageId: settledSteer.messageId,
                  cause,
                },
              ).pipe(
                Effect.andThen(
                  retryAfterCommit(
                    `reconcile-steer:${threadId}:${settledSteer.messageId}`,
                    threadDispatch.withLock(threadId, reconcileSettledSteer),
                    { threadId, messageId: settledSteer.messageId },
                  ),
                ),
              ),
          ),
        );
      }
      const sourceRunId = options?.sourceRunId;
      if (sourceRunId !== undefined) {
        // A continuation that made no run leaves no retry to take over its source's restart load.
        const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [sourceRunId],
          includeRestartContinuations: true,
        });
        if (!runs.some((run) => run.restartContinuationOfRunId === sourceRunId)) {
          yield* endRestartLoad(threadId, sourceRunId);
        }
        // Unread steers deferred while a crash continuation was pending either queue behind the
        // dispatched continuation or fall back to normal post-failure requeue if it declined.
        yield* threadDispatch
          .withLock(
            threadId,
            requeueUnreadSteers(threadId, [sourceRunId], {
              ignoreCrashContinuationOfRunId: sourceRunId,
            }),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to requeue unread steers after continuation", {
                threadId,
                sourceRunId,
                cause,
              }),
            ),
          );
      }
      const parentThreadId = yield* appOwnedSubagentParentThreadId(threadId);
      if (parentThreadId === undefined) return;
      if (
        sourceRunId === undefined &&
        !(yield* projectionStore.hasPendingDelegatedCompletion(threadId))
      )
        return;
      yield* threadDispatch.withLock(
        parentThreadId,
        offerChildTaskDeliveries(parentThreadId, threadId).pipe(
          Effect.andThen(
            finalizeAppOwnedSubagent(
              threadId,
              sourceRunId === undefined ? undefined : { settledContinuationOf: sourceRunId },
            ),
          ),
        ),
      );
    },
    (effect, threadId, _options) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const taskAwaitsCapture = (
    child: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
    taskId: NodeId,
    capturing: OrchestrationV2Run | undefined,
    task: Pick<OrchestrationV2Subagent, "result" | "cancelledRunId"> | undefined,
  ) => {
    if (capturing === undefined) return false;
    // A Monitor-woken run is an unsettled task's work, not an acknowledgement after its report.
    const unsettled =
      task !== undefined && task.result === null && task.cancelledRunId === undefined;
    const owns = (id: NodeId) =>
      delegatedTaskRuns(child, id).some((run) => run.id === capturing.id);
    if (owns(taskId)) return true;
    // The task the thread was forked for owns every run no follow-up owns.
    const followUpIds = new Set(child.runs.flatMap((run) => run.delegatedTaskId ?? []));
    return (
      child.thread.forkedFrom?.type === "node" &&
      child.thread.forkedFrom.nodeId === taskId &&
      !followUpIds.has(taskId) &&
      (unsettled || !monitorUpdateRunIds(child.messages, child.runs).has(capturing.id)) &&
      ![...followUpIds].some(owns)
    );
  };

  const cancelDelegatedTask: OrchestratorV2Shape["cancelDelegatedTask"] = Effect.fn(
    "Orchestrator.cancelDelegatedTask",
  )(function* (input) {
    const { command } = input;
    return yield* threadDispatch.withLock(
      input.parentThreadId,
      Effect.gen(function* () {
        const { subagents } = yield* projectionStore
          .getThreadRecords(input.parentThreadId, ["subagents"], { subagentIds: [input.taskId] })
          .pipe(mapDispatchError(command));
        const task = subagents.find(
          (candidate) =>
            candidate.id === input.taskId &&
            candidate.origin === "app_owned" &&
            candidate.childThreadId === command.threadId &&
            isOrchestrationV2WorkActive(candidate.status),
        );
        const readChild = projectionStore
          .getThreadRecords(
            command.threadId,
            ["runs", "messages", "subagents", "providerThreads"],
            { messageRoles: ["user"] },
          )
          .pipe(mapDispatchError(command));
        const child = yield* readChild;
        const followUpRuns = delegatedTaskRuns(child, input.taskId);
        const followUpRun = delegatedTaskResultRun(followUpRuns);
        // The task stays open until the capture of its ended turn lands.
        const capturing = yield* runAwaitingCapture(command.threadId).pipe(
          mapDispatchError(command),
        );
        const unsettled =
          taskAwaitsCapture(child, input.taskId, capturing, task) ||
          (followUpRun === undefined
            ? child.thread.forkedFrom?.type === "node" &&
              child.thread.forkedFrom.nodeId === input.taskId &&
              progressAfterTurn(child).state !== "result_available"
            : delegatedTaskTerminalStatus(runOutcome(followUpRun)) === null ||
              delegatedTaskAwaitsWork(followUpRuns, child));
        yield* threadDispatch.withLock(
          command.threadId,
          Effect.gen(function* () {
            // Hold intake closed until descendants stop and this thread's Stop commits.
            yield* input.stopDescendants((command) =>
              commandThreadId(command) === input.command.threadId
                ? dispatchWithReceiptEffect(command)
                : dispatchWithReceipt(command),
            );
            const child = yield* readChild;
            // The Stop committing with the marker holds the queue, so a queued run is not the one cut.
            const followUpRun = delegatedTaskResultRun(
              delegatedTaskRuns(child, input.taskId).map((run) =>
                run.status === "queued" ? { ...run, queueHeld: true } : run,
              ),
            );
            const activeRun = child.runs
              .filter(isLiveRun)
              .toSorted((a, b) => b.ordinal - a.ordinal)[0];
            const cancelledRun = followUpRun ?? activeRun ?? progressAfterTurn(child).resultRun;
            const now = yield* DateTime.now;
            const cancelledTask =
              task !== undefined && unsettled && cancelledRun !== undefined
                ? { ...task, cancelledRunId: cancelledRun.id, updatedAt: now }
                : undefined;
            // The marker, Stop receipt and interrupt outbox commit together under both locks.
            yield* dispatchWithReceiptEffect(command, [], cancelledTask);
          }),
        );
        yield* finalizeAppOwnedSubagent(command.threadId).pipe(mapDispatchError(command));
      }),
    );
  });

  const shellProjectionError = (cause: unknown) =>
    new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });

  const streamDomainEventsFrom: OrchestratorV2Shape["streamDomainEventsFrom"] = (afterSequence) =>
    eventSink.stream({ afterSequence }).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
    );

  return OrchestratorV2.of({
    resumeQueuedRuns,
    recoverDelegatedTasks: Effect.andThen(releaseSteersLeftByShutdown, recoverDelegatedTasks),
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
    interruptRunFollowingRestart,
    restartContinuationPending: Effect.fn("OrchestratorV2.restartContinuationPending")(
      function (run) {
        return awaitsRestartContinuation(run).pipe(Effect.orElseSucceed(() => false));
      },
    ),
    awaitLatestRunCapture,
    delegatedTaskAwaitsCapture: Effect.fn("OrchestratorV2.delegatedTaskAwaitsCapture")(
      function* (childThreadId, taskId) {
        const child = yield* projectionStore.getThreadRecords(childThreadId, ["runs", "messages"], {
          messageRoles: ["user"],
        });
        const parentThreadId = child.thread.lineage.parentThreadId;
        const task =
          parentThreadId === null
            ? undefined
            : (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
                subagentIds: [taskId],
              })).subagents.find((candidate) => candidate.id === taskId);
        return taskAwaitsCapture(child, taskId, yield* runAwaitingCapture(childThreadId), task);
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        ),
    ),
    awaitRestartContinuation: Effect.fn("OrchestratorV2.awaitRestartContinuation")(function (run) {
      return Effect.all(
        [
          effectOutbox.awaitSettled(`effect:restart-continuation:${run.id}`).pipe(Effect.ignore),
          effectOutbox.awaitSettled(`effect:crash-continuation:${run.id}`).pipe(Effect.ignore),
        ],
        { discard: true },
      );
    }),
    steerDeliveryPending: Effect.fn("OrchestratorV2.steerDeliveryPending")(
      function (threadId, messageId) {
        return effectOutbox.steersInFlight({ threadId, messageId }).pipe(
          Effect.map((effectIds) => effectIds.length > 0),
          Effect.orElseSucceed(() => false),
        );
      },
    ),
    awaitSteerDelivery: Effect.fn("OrchestratorV2.awaitSteerDelivery")(
      function (threadId, messageId) {
        return effectOutbox
          .steersInFlight({ threadId, messageId })
          .pipe(
            Effect.flatMap(
              Effect.forEach((effectId) => effectOutbox.awaitSettled(effectId), { discard: true }),
            ),
            Effect.ignore,
          );
      },
    ),
    dispatch: dispatchWithReceipt,
    autoArmLimitRecovery: Effect.fn("OrchestratorV2.autoArmLimitRecovery")(function (input) {
      return threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* projectionStore
            .getThread(input.threadId)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
              ),
            );
          // Stop or an explicit recovery choice can commit after the sweep reads its candidate.
          if (
            thread.limitRecovery?.runId === input.limitRecovery.runId &&
            thread.limitRecovery.resetAt === input.limitRecovery.resetAt
          )
            return;
          let command = { type: "thread.metadata.update", ...input } as const;
          const receipt = yield* commandReceipts
            .getByCommandId(input.commandId)
            .pipe(mapDispatchError(command));
          // A consumed receipt cannot restore an arm rejected or cleared by earlier settlement.
          if (Option.isSome(receipt)) {
            command = {
              ...command,
              commandId: yield* idAllocator.allocate
                .command({ fixtureName: "usage-limit-recovery", commandName: "retry-arm" })
                .pipe(mapDispatchError(command)),
            };
          }
          // A Stop that reached the run before its limit failure landed had nothing to disarm.
          const stopped = yield* stopReachedRun(command, input.threadId, input.limitRecovery.runId);
          yield* dispatchWithReceiptEffect(
            stopped
              ? {
                  ...command,
                  limitRecovery: { ...input.limitRecovery, autoResume: false, snooze: false },
                }
              : command,
          );
        }),
      );
    }),
    searchThreadStream: (input) =>
      projectionStore
        .searchThreadStream(input)
        .pipe(
          Stream.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    searchThread: Effect.fn("OrchestratorV2.searchThread")(function (input) {
      return projectionStore
        .searchThread(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadHistoryPage: Effect.fn("OrchestratorV2.getThreadHistoryPage")(
      function (threadId, cursor, throughEntryId, conversationOnly, workMode) {
        return projectionStore
          .getThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, workMode)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTimelinePage: Effect.fn("OrchestratorV2.getTimelinePage")(function (threadId, options) {
      return projectionStore
        .getTimelinePage(threadId, options)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessageCount: Effect.fn("OrchestratorV2.getMessageCount")(function (threadId) {
      return projectionStore
        .getMessageCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getRunCount: Effect.fn("OrchestratorV2.getRunCount")(function (threadId) {
      return projectionStore
        .getRunCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessagesById: Effect.fn("OrchestratorV2.getMessagesById")(function (threadId, messageIds) {
      return projectionStore
        .getMessagesById(threadId, messageIds)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getTranscriptByteFloor: Effect.fn("OrchestratorV2.getTranscriptByteFloor")(
      function (threadId, limit) {
        return projectionStore
          .getTranscriptByteFloor(threadId, limit)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTurnItem: Effect.fn("OrchestratorV2.getTurnItem")(function (input) {
      return projectionStore
        .getTurnItem(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadRecords: Effect.fn("OrchestratorV2.getThreadRecords")(
      function (threadId, fields, filter) {
        return projectionStore
          .getThreadRecords(threadId, fields, filter)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getWorkspaceMoveBlocker,
    hasUnsettledCheckpointCapture,
    hasUnreadSteer: Effect.fn("Orchestrator.hasUnreadSteer")(
      function* (threadId: ThreadId, messageId: MessageId) {
        // The item starts completed. A provider that buffers the steer marks it pending during delivery.
        if ((yield* effectOutbox.listUnsettledSteerEffectIds(threadId, messageId)).length > 0) {
          return true;
        }
        const item = yield* projectionStore.getTurnItem({
          threadId,
          itemId: idAllocator.derive.userTurnItem({ messageId }),
        });
        return item !== null && isUnreadSteer(item);
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        ),
    ),
    awaitActiveSteerDelivery,
    listAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    findAppOwnedTaskThreadId: Effect.fn("OrchestratorV2.findAppOwnedTaskThreadId")(
      function (taskId) {
        return projectionStore
          .findAppOwnedTaskThreadId(taskId)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    getThreadProjection: Effect.fn("OrchestratorV2.getThreadProjection")(function (threadId) {
      return projectionStore
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getCheckpointContext: Effect.fn("OrchestratorV2.getCheckpointContext")(function (threadId) {
      return projectionStore
        .getCheckpointContext(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshot: Effect.fn("OrchestratorV2.getThreadSnapshot")(function (threadId) {
      return projectionStore
        .getThreadSnapshot(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshotWindow: Effect.fn("OrchestratorV2.getThreadSnapshotWindow")(
      function (threadId, options) {
        return projectionStore
          .getThreadSnapshotWindow(threadId, options)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getPullRequestSnapshot: Effect.fn("OrchestratorV2.getPullRequestSnapshot")(function (options) {
      return projectionStore
        .getPullRequestSnapshot(options)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getAgentAwarenessSnapshot: Effect.fn("OrchestratorV2.getAgentAwarenessSnapshot", {
      attributes: routineSpan,
    })(function (threadId, options) {
      return projectionStore
        .getAgentAwarenessSnapshot(threadId, options)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getShellSnapshot: Effect.fn("OrchestratorV2.getShellSnapshot")(function (options) {
      return projectionStore.getShellSnapshot(options).pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveSubagentThreadIds: Effect.fn("OrchestratorV2.listActiveSubagentThreadIds")(
      function () {
        return projectionStore
          .listActiveSubagentThreadIds()
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    countThreads: Effect.fn("OrchestratorV2.countThreads")(function () {
      return projectionStore.countThreads().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveShellIndex: Effect.fn("OrchestratorV2.listActiveShellIndex")(function () {
      return projectionStore.listActiveShellIndex().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveThreads: Effect.fn("OrchestratorV2.listActiveThreads")(
      function (projectId, liveCandidatesOnly) {
        return projectionStore
          .listActiveThreads(projectId, liveCandidatesOnly)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    listOlderSettledThreads: Effect.fn("OrchestratorV2.listOlderSettledThreads")(function (query) {
      return projectionStore
        .listOlderSettledThreads(query)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    readShellSnapshot: Effect.fn("OrchestratorV2.readShellSnapshot")(function (options) {
      return projectionStore
        .readShellSnapshot(options)
        .pipe(
          Effect.mapError(shellProjectionError),
          Effect.map(Effect.mapError(shellProjectionError)),
        );
    }),
    getThreadShell: Effect.fn("OrchestratorV2.getThreadShell")(function (threadId) {
      return projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadLinkMetadata: Effect.fn("OrchestratorV2.getThreadLinkMetadata")(function (threadIds) {
      return projectionStore
        .getThreadLinkMetadata(threadIds)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadTitles: Effect.fn("OrchestratorV2.getThreadTitles")(function (threadIds) {
      return projectionStore.getThreadTitles(threadIds).pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadEventSequence: Effect.fn("OrchestratorV2.getThreadEventSequence")(function (threadId) {
      return eventSink
        .latestSequence({ threadId })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    transitionProviderThreadStatus: Effect.fn("OrchestratorV2.transitionProviderThreadStatus")(
      function* (input) {
        return yield* threadDispatch.withLock(
          input.threadId,
          Effect.gen(function* () {
            const records = yield* projectionStore
              .getThreadRecords(input.threadId, [
                "providerThreads",
                "runs",
                "runtimeRequests",
                "subagents",
              ])
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
                ),
              );
            const providerThread = records.providerThreads.find(
              (candidate) => candidate.id === input.providerThreadId,
            );
            if (providerThread === undefined) return null;
            if (
              input.expectedStatuses !== undefined &&
              !input.expectedStatuses.includes(providerThread.status)
            ) {
              return null;
            }
            if (
              input.expectedUpdatedAt !== undefined &&
              DateTime.toEpochMillis(providerThread.updatedAt) !==
                DateTime.toEpochMillis(input.expectedUpdatedAt)
            ) {
              return null;
            }
            if (input.requireIdle === true) {
              const hasActiveRun = records.runs.some(
                (run) => isActiveRun(run) || run.status === "queued",
              );
              const hasPendingRequest = records.runtimeRequests.some(
                (request) => request.status === "pending",
              );
              const hasActiveSubagent = records.subagents.some((subagent) =>
                isOrchestrationV2WorkActive(subagent.status),
              );
              const sessionLive =
                providerThread.providerSessionId === null
                  ? false
                  : yield* providerSessions
                      .isLive(providerThread.providerSessionId)
                      .pipe(Effect.catchCause(() => Effect.succeed(true)));
              if (hasActiveRun || hasPendingRequest || hasActiveSubagent || sessionLive) {
                return null;
              }
            }
            const previousStatus = providerThread.status;
            if (previousStatus === input.nextStatus) {
              return { previousStatus, updatedAt: providerThread.updatedAt };
            }
            const now = yield* DateTime.now;
            yield* writeSystemEvents([
              {
                type: "provider-thread.updated",
                threadId: input.threadId,
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  status: input.nextStatus,
                  updatedAt: now,
                },
              },
            ]).pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
              ),
            );
            return { previousStatus, updatedAt: now };
          }),
        );
      },
    ),
    streamStoredEvents: eventSink.stream().pipe(
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
    streamStoredEventsFrom: (input) =>
      eventSink.stream({ bounded: true, ...input }).pipe(
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
    getLatestEventSequence: eventSink
      .latestSequence()
      .pipe(Effect.mapError((cause) => new OrchestratorDomainEventStreamError({ cause }))),
    // Start at the latest sequence; awareness needs no historical replay.
    streamDomainEvents: Stream.unwrap(
      eventSink.latestSequence().pipe(
        Effect.map(streamDomainEventsFrom),
        Effect.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
      ),
    ),
    streamDomainEventsFrom,
  });
});

export const layer: Layer.Layer<
  OrchestratorV2,
  never,
  | BackgroundCompactions
  | CheckpointServiceV2
  | FileSystem.FileSystem
  | Path.Path
  | CommandPolicyV2
  | CommandReceiptStoreV2
  | ContextHandoffServiceV2
  | EffectOutbox.EffectOutboxV2
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectStore.ProjectStoreV2
  | ProviderAdapterRegistryV2
  | ProviderSessionManagerV2
  | ProviderSwitchServiceV2
  | ProjectionStoreV2
  | RuntimePolicyV2
  | ServerSettings.ServerSettingsService
  | SqlClient.SqlClient
  | TaskFolderStore.TaskFolderStore
  | ThreadForkServiceV2
> = Layer.effect(OrchestratorV2, makeOrchestrator()).pipe(
  // Layers memoize by reference, so this is the tracker ThreadLaunchService holds workspaces in.
  Layer.provide(Layer.merge(ThreadCommandExecutor.layer, WorktreeSetupTracker.layer)),
);
