import * as HostProcess from "@onicode/shared/HostProcess";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as CliError from "effect/cli/CliError";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import { restoreColdPayloads } from "./restoreColdPayloads.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@onicode/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";

const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
  [4, "ProviderSessionRuntime", () => import("./Migrations/004_ProviderSessionRuntime.ts")],
  [5, "Projections", () => import("./Migrations/005_Projections.ts")],
  [
    6,
    "ProjectionThreadSessionRuntimeModeColumns",
    () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
  ],
  [
    7,
    "ProjectionThreadMessageAttachments",
    () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
  ],
  [
    8,
    "ProjectionThreadActivitySequence",
    () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
  ],
  [9, "ProviderSessionRuntimeMode", () => import("./Migrations/009_ProviderSessionRuntimeMode.ts")],
  [
    10,
    "ProjectionThreadsRuntimeMode",
    () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
  ],
  [
    11,
    "OrchestrationThreadCreatedRuntimeMode",
    () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
  ],
  [
    12,
    "ProjectionThreadsInteractionMode",
    () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
  ],
  [
    13,
    "ProjectionThreadProposedPlans",
    () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
  ],
  [
    14,
    "ProjectionThreadProposedPlanImplementation",
    () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
  ],
  [
    15,
    "ProjectionTurnsSourceProposedPlan",
    () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
  ],
  [
    16,
    "CanonicalizeModelSelections",
    () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
  ],
  [
    17,
    "ProjectionThreadsArchivedAt",
    () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
  ],
  [
    18,
    "ProjectionThreadsArchivedAtIndex",
    () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
  ],
  [
    19,
    "ProjectionSnapshotLookupIndexes",
    () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
  ],
  [20, "AuthAccessManagement", () => import("./Migrations/020_AuthAccessManagement.ts")],
  [21, "AuthSessionClientMetadata", () => import("./Migrations/021_AuthSessionClientMetadata.ts")],
  [
    22,
    "AuthSessionLastConnectedAt",
    () => import("./Migrations/022_AuthSessionLastConnectedAt.ts"),
  ],
  [
    23,
    "ProjectionThreadShellSummary",
    () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
  ],
  [
    24,
    "BackfillProjectionThreadShellSummary",
    () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
  ],
  [
    25,
    "CleanupInvalidProjectionPendingApprovals",
    () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
  ],
  [
    26,
    "CanonicalizeModelSelectionOptions",
    () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
  ],
  [
    27,
    "ProviderSessionRuntimeInstanceId",
    () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
  ],
  [
    28,
    "ProjectionThreadSessionInstanceId",
    () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
  ],
  [
    29,
    "ProjectionThreadDetailOrderingIndexes",
    () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
  ],
  [
    30,
    "ProjectionThreadShellArchiveIndexes",
    () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
  ],
  [31, "AuthAuthorizationScopes", () => import("./Migrations/031_AuthAuthorizationScopes.ts")],
  [
    32,
    "AuthPairingProofKeyThumbprint",
    () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
  ],
  [33, "ProjectionThreadsSettled", () => import("./Migrations/033_ProjectionThreadsSettled.ts")],
  [34, "ProjectionThreadsSnoozed", () => import("./Migrations/034_ProjectionThreadsSnoozed.ts")],
  [
    35,
    "ProjectionThreadTitleRegeneration",
    () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
  ],
  [36, "ProjectionThreadsPinned", () => import("./Migrations/036_ProjectionThreadsPinned.ts")],
  [
    37,
    "ProjectionTurnsKeysetIndex",
    () => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"),
  ],
  [
    38,
    "ProjectionThreadsPinOrderKey",
    () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
  ],
  [
    39,
    "ProjectionProjectsDefaultThreadEnvMode",
    () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
  ],
  [
    40,
    "ProjectionProjectFaviconPath",
    () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
  ],
  [
    41,
    "AuthSessionClientConnection",
    () => import("./Migrations/041_AuthSessionClientConnection.ts"),
  ],
  [
    42,
    "ProjectionThreadLinkedPullRequest",
    () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
  ],
  [
    43,
    "ProjectionThreadsUnsettledAt",
    () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
  ],
  [
    44,
    "ClearAutomaticProjectModelDefaults",
    () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
  ],
  [
    45,
    "ProjectionProjectsAutoPull",
    () => import("./Migrations/045_ProjectionProjectsAutoPull.ts"),
  ],
  [
    46,
    "RepairAutomaticSettlementTimestamps",
    () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
  ],
  [47, "ProjectionProjectIcon", () => import("./Migrations/047_ProjectionProjectIcon.ts")],
  [
    48,
    "ProjectionThreadBranchPullRequest",
    () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
  ],
  [
    49,
    "ProjectionThreadsActiveOrderKey",
    () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
  ],
  [
    50,
    "ProjectionThreadPullRequests",
    () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
  ],
  [
    51,
    "ProjectionThreadMessageContext",
    () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
  ],
  [
    52,
    "ProjectionThreadTitleState",
    () => import("./Migrations/052_ProjectionThreadTitleState.ts"),
  ],
  [53, "PullRequestFilesViewed", () => import("./Migrations/053_PullRequestFilesViewed.ts")],
  [
    54,
    "ProjectionThreadsAutoSettleDisabledAt",
    () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
  ],
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
  [55, "OrchestrationV2", () => import("./Migrations/055_OrchestrationV2.ts")],
  [
    56,
    "RemoveRedundantProjectionIndexes",
    () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
  ],
  [57, "ScheduledTaskWebhooks", () => import("./Migrations/057_ScheduledTaskWebhooks.ts")],
  [58, "WebhookRelayDeliveries", () => import("./Migrations/058_WebhookRelayDeliveries.ts")],
  [59, "McpAppModelContext", () => import("./Migrations/059_McpAppModelContext.ts")],
  [
    60,
    "ThreadSnapshotWindowIndexes",
    () => import("./Migrations/060_ThreadSnapshotWindowIndexes.ts"),
  ],
  [61, "PullRequestReviewGuides", () => import("./Migrations/061_PullRequestReviewGuides.ts")],
  [62, "ThreadFailureLookupIndex", () => import("./Migrations/062_ThreadFailureLookupIndex.ts")],
  [63, "DropUnusedV1Projections", () => import("./Migrations/063_DropUnusedV1Projections.ts")],
  [
    64,
    "CanonicalizeThreadPullRequestLinks",
    () => import("./Migrations/064_CanonicalizeThreadPullRequestLinks.ts"),
  ],
  [65, "CodexUsageNativeTurnIndex", () => import("./Migrations/065_CodexUsageNativeTurnIndex.ts")],
  [
    66,
    "RepairClientSettlementTimestamps",
    () => import("./Migrations/066_RepairClientSettlementTimestamps.ts"),
  ],
  [67, "WebhookDedupe", () => import("./Migrations/067_WebhookDedupe.ts")],
  [68, "ShellStopRequestIndex", () => import("./Migrations/068_ShellStopRequestIndex.ts")],
  [69, "ThreadMessageSearch", () => import("./Migrations/069_ThreadMessageSearch.ts")],
  [70, "PeerLinks", () => import("./Migrations/070_PeerLinks.ts")],
  [71, "PeerLinkFence", () => import("./Migrations/071_PeerLinkFence.ts")],
  [72, "WaitingLinkRequestIndex", () => import("./Migrations/072_WaitingLinkRequestIndex.ts")],
  [73, "ActiveTurnItemIndexes", () => import("./Migrations/073_ActiveTurnItemIndexes.ts")],
  [
    74,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  [75, "SubagentDeliveryState", () => import("./Migrations/075_SubagentDeliveryState.ts")],
  [
    76,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/076_ProjectionProjectsPinArchive.ts"),
  ],
  [
    77,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/077_RepairBooleanSettledOverride.ts"),
  ],
  [
    78,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/078_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  [79, "DelegatedRecoveryIndexes", () => import("./Migrations/079_DelegatedRecoveryIndexes.ts")],
  [80, "ScheduledTaskThreadMode", () => import("./Migrations/080_ScheduledTaskThreadMode.ts")],
  [
    81,
    "DropWebhookRelayDeliveries",
    () => import("./Migrations/081_DropWebhookRelayDeliveries.ts"),
  ],
  [82, "RemoveGuestShares", () => import("./Migrations/082_RemoveGuestShares.ts")],
  [83, "RemoveWebhookTasks", () => import("./Migrations/083_RemoveWebhookTasks.ts")],
  [84, "RemoveBrowserSessions", () => import("./Migrations/084_RemoveBrowserSessions.ts")],
  [85, "RemoveClientBrowser", () => import("./Migrations/085_RemoveClientBrowser.ts")],
  [
    86,
    "ProjectionMessageSearchText",
    () => import("./Migrations/086_ProjectionMessageSearchText.ts"),
  ],
  [87, "TurnItemConversationIndex", () => import("./Migrations/087_TurnItemConversationIndex.ts")],
  [88, "PushDevices", () => import("./Migrations/088_PushDevices.ts")],
  [89, "CommandReadIndexes", () => import("./Migrations/089_CommandReadIndexes.ts")],
  [90, "LastExecutedRunIndex", () => import("./Migrations/090_LastExecutedRunIndex.ts")],
  [91, "TurnItemCounts", () => import("./Migrations/091_TurnItemCounts.ts")],
  [92, "QueuedTurnInputIndex", () => import("./Migrations/092_QueuedTurnInputIndex.ts")],
  [
    93,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/093_ProjectionProjectsCustomTitle.ts"),
  ],
  [94, "TurnItemTypeStatusIndex", () => import("./Migrations/094_TurnItemTypeStatusIndex.ts")],
  [95, "PushLiveActivityStartedAt", () => import("./Migrations/095_PushLiveActivityStartedAt.ts")],
  [96, "ShellThreadReadIndexes", () => import("./Migrations/096_ShellThreadReadIndexes.ts")],
  [
    97,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/097_QueuedTurnInputIndexJsonValid.ts"),
  ],
  [98, "ProviderTurnAttemptIndex", () => import("./Migrations/098_ProviderTurnAttemptIndex.ts")],
  [
    99,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/099_TurnItemMessageOrdinalIndex.ts"),
  ],
  [100, "TurnItemInlineWorkOutput", () => import("./Migrations/100_TurnItemInlineWorkOutput.ts")],
  [
    101,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/101_RepairStaleTitleRegeneration.ts"),
  ],
  [102, "IssueTrackerBindings", () => import("./Migrations/102_IssueTrackerBindings.ts")],
  [103, "ActiveShellIndexIndexes", () => import("./Migrations/103_ActiveShellIndexIndexes.ts")],
  [104, "BackgroundRecoveryIndexes", () => import("./Migrations/104_BackgroundRecoveryIndexes.ts")],
  [105, "TurnStartReadIndexes", () => import("./Migrations/105_TurnStartReadIndexes.ts")],
  [106, "DelegatedTaskReadIndexes", () => import("./Migrations/106_DelegatedTaskReadIndexes.ts")],
  [107, "ThreadItemCounts", () => import("./Migrations/107_ThreadItemCounts.ts")],
  [
    108,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/108_IssueTrackerAdditionalScopes.ts"),
  ],
  [
    109,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/109_ProjectionProjectsTrackedFolders.ts"),
  ],
  [110, "TaskFolders", () => import("./Migrations/110_TaskFolders.ts")],
  [111, "WorktreePathKeyIndex", () => import("./Migrations/111_WorktreePathKeyIndex.ts")],
  [112, "DeferredSlashCommandIndex", () => import("./Migrations/112_DeferredSlashCommandIndex.ts")],
  [113, "IssueTrackerAccounts", () => import("./Migrations/113_IssueTrackerAccounts.ts")],
  [114, "Workflows", () => import("./Migrations/114_Workflows.ts")],
  [115, "ReadableEscapedLinkLabels", () => import("./Migrations/115_ReadableEscapedLinkLabels.ts")],
  [116, "DeferredSkillCommandIndex", () => import("./Migrations/116_DeferredSkillCommandIndex.ts")],
  [117, "SupersededRunAttemptIndex", () => import("./Migrations/117_SupersededRunAttemptIndex.ts")],
  [
    118,
    "ActiveShellIndexWorkflowStep",
    () => import("./Migrations/118_ActiveShellIndexWorkflowStep.ts"),
  ],
  [119, "RestoreWebhooks", () => import("./Migrations/119_RestoreWebhooks.ts")],
  [
    120,
    "ReadableLinkLabelsAfterBracket",
    () => import("./Migrations/120_ReadableLinkLabelsAfterBracket.ts"),
  ],
  [121, "LayoutCommandApprovals", () => import("./Migrations/121_LayoutCommandApprovals.ts")],
  [122, "WorkflowSkippedRuns", () => import("./Migrations/122_WorkflowSkippedRuns.ts")],
  [123, "WorkflowRunIndexes", () => import("./Migrations/123_WorkflowRunIndexes.ts")],
  [124, "WorkflowRunTags", () => import("./Migrations/124_WorkflowRunTags.ts")],
  [125, "ForkHistoryMembership", () => import("./Migrations/125_ForkHistoryMembership.ts")],
  [126, "WorkflowMailSender", () => import("./Migrations/126_WorkflowMailSender.ts")],
  [127, "WorkflowPools", () => import("./Migrations/127_WorkflowPools.ts")],
  [128, "WorkflowRunSubject", () => import("./Migrations/128_WorkflowRunSubject.ts")],
  [129, "EscapedLinkLabelsAsText", () => import("./Migrations/129_EscapedLinkLabelsAsText.ts")],
  [
    130,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/130_PeerLinkReachabilityErrors.ts"),
  ],
  [131, "ScheduledSessionRuns", () => import("./Migrations/131_ScheduledSessionRuns.ts")],
  [
    132,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/132_ActiveShellIndexDelegatedFrom.ts"),
  ],
  [133, "ReadableLinkAddresses", () => import("./Migrations/133_ReadableLinkAddresses.ts")],
  [134, "WorkflowOpenedRunReceipts", () => import("./Migrations/134_WorkflowOpenedRunReceipts.ts")],
  [135, "WorkflowRunTagIndex", () => import("./Migrations/135_WorkflowRunTagIndex.ts")],
  [136, "PullRequestThreadIndex", () => import("./Migrations/136_PullRequestThreadIndex.ts")],
  [
    137,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/137_WorkflowRunReferenceLookup.ts"),
  ],
  [
    138,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/138_ScheduledTaskPendingOutcome.ts"),
  ],
  [139, "ScheduledRunPromptIndex", () => import("./Migrations/139_ScheduledRunPromptIndex.ts")],
  [
    140,
    "RunRestartContinuationIndex",
    () => import("./Migrations/140_RunRestartContinuationIndex.ts"),
  ],
  [141, "PendingSettleScripts", () => import("./Migrations/141_PendingSettleScripts.ts")],
  [142, "CleanMessageSearchIndex", () => import("./Migrations/142_CleanMessageSearchIndex.ts")],
  [143, "CodeModeState", () => import("./Migrations/143_CodeModeState.ts")],
  [144, "CodeModeServerAllows", () => import("./Migrations/144_CodeModeServerAllows.ts")],
  [145, "CodeModeServerAllowDigest", () => import("./Migrations/145_CodeModeServerAllowDigest.ts")],
  [146, "AgentInstructions", () => import("./Migrations/146_AgentInstructions.ts")],
  [147, "Plugins", () => import("./Migrations/147_Plugins.ts")],
  [148, "DropCodeModeBindings", () => import("./Migrations/148_DropCodeModeBindings.ts")],
  [149, "WorkflowRunResultPreviews", () => import("./Migrations/149_WorkflowRunResultPreviews.ts")],
  [
    150,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/150_DropCommandReceiptSequenceIndex.ts"),
  ],
  [
    151,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/151_StripStoredToolOutputImageBytes.ts"),
  ],
  [152, "RepoBindings", () => import("./Migrations/152_RepoBindings.ts")],
  [153, "ScheduledTaskMovedFrom", () => import("./Migrations/153_ScheduledTaskMovedFrom.ts")],
  [
    154,
    "UnreadDelegatedSteerRecoveryIndex",
    () => import("./Migrations/154_UnreadDelegatedSteerRecoveryIndex.ts"),
  ],
  [
    155,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/155_RefreshLinkLabelSearchText.ts"),
  ],
  [156, "ScheduledTaskGateScript", () => import("./Migrations/156_ScheduledTaskGateScript.ts")],
  [157, "WorktreeSetupFailures", () => import("./Migrations/157_WorktreeSetupFailures.ts")],
  [
    158,
    "PendingDelegatedCompletionRecoveryIndex",
    () => import("./Migrations/158_PendingDelegatedCompletionRecoveryIndex.ts"),
  ],
  [159, "DeferredSecretRequests", () => import("./Migrations/159_DeferredSecretRequests.ts")],
  [
    160,
    "ShellPendingIndexExcludeIdle",
    () => import("./Migrations/160_ShellPendingIndexExcludeIdle.ts"),
  ],
  [
    161,
    "TurnItemFailedCommandInlineWorkOutput",
    () => import("./Migrations/161_TurnItemFailedCommandInlineWorkOutput.ts"),
  ],
  [162, "ThreadTouchIndexes", () => import("./Migrations/162_ThreadTouchIndexes.ts")],
  [163, "ColdPayloads", () => import("./Migrations/163_ColdPayloads.ts")],
  [
    164,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/164_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [
    165,
    "RestoreScheduledSessionRuns",
    () => import("./Migrations/165_RestoreScheduledSessionRuns.ts"),
  ],
  [
    166,
    "CodeModeCallsThreadBlobsIndex",
    () => import("./Migrations/166_CodeModeCallsThreadBlobsIndex.ts"),
  ],
  [167, "EffectClaimIndex", () => import("./Migrations/167_EffectClaimIndex.ts")],
  [168, "SecretRequestLeases", () => import("./Migrations/168_SecretRequestLeases.ts")],
  [169, "ProviderPoolHealth", () => import("./Migrations/169_ProviderPoolHealth.ts")],
  [
    170,
    "DropLegacyPluginSecretReferences",
    () => import("./Migrations/170_DropLegacyPluginSecretReferences.ts"),
  ],
  [
    171,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/171_TurnItemFoldPlanningIndexes.ts"),
  ],
  [172, "LimitRecoveryWakeIndex", () => import("./Migrations/172_LimitRecoveryWakeIndex.ts")],
  [173, "PendingHandoffIndex", () => import("./Migrations/173_PendingHandoffIndex.ts")],
  [174, "ThreadWorktreeLookupIndex", () => import("./Migrations/174_ThreadWorktreeLookupIndex.ts")],
  [175, "IssueThreadIndex", () => import("./Migrations/175_IssueThreadIndex.ts")],
  [176, "ScheduledTaskSendMode", () => import("./Migrations/176_ScheduledTaskSendMode.ts")],
  [
    177,
    "SubagentResultTransferIndex",
    () => import("./Migrations/177_SubagentResultTransferIndex.ts"),
  ],
  [178, "EffectOutboxPruneIndex", () => import("./Migrations/178_EffectOutboxPruneIndex.ts")],
  [179, "WorkflowStepThreadIndex", () => import("./Migrations/179_WorkflowStepThreadIndex.ts")],
  [
    180,
    "ScheduledTaskAccountRouting",
    () => import("./Migrations/180_ScheduledTaskAccountRouting.ts"),
  ],
  [181, "ActiveThreadGroupIndex", () => import("./Migrations/181_ActiveThreadGroupIndex.ts")],
  [182, "WebhookTaskDueIndex", () => import("./Migrations/182_WebhookTaskDueIndex.ts")],
  [183, "RunUpdatedEventIndex", () => import("./Migrations/183_RunUpdatedEventIndex.ts")],
  [
    184,
    "WorkflowRunsByWorkflowIndex",
    () => import("./Migrations/184_WorkflowRunsByWorkflowIndex.ts"),
  ],
  [185, "WorkflowExpiryIndexes", () => import("./Migrations/185_WorkflowExpiryIndexes.ts")],
  [186, "WorkflowRunningStepIndex", () => import("./Migrations/186_WorkflowRunningStepIndex.ts")],
  [187, "FreshContextRunIndex", () => import("./Migrations/187_FreshContextRunIndex.ts")],
  [
    188,
    "WorkflowRunsParentWaitIndex",
    () => import("./Migrations/188_WorkflowRunsParentWaitIndex.ts"),
  ],
  [189, "LiveRunForkIndex", () => import("./Migrations/189_LiveRunForkIndex.ts")],
  [
    190,
    "ProjectSettledThreadsIndex",
    () => import("./Migrations/190_ProjectSettledThreadsIndex.ts"),
  ],
  [
    191,
    "TimelineHistoryReadIndexes",
    () => import("./Migrations/191_TimelineHistoryReadIndexes.ts"),
  ],
  [
    192,
    "LegacyCommandReceiptsIndex",
    () => import("./Migrations/192_LegacyCommandReceiptsIndex.ts"),
  ],
  [193, "ThreadMessageCjkSearch", () => import("./Migrations/193_ThreadMessageCjkSearch.ts")],
  [
    194,
    "ProviderThreadNativeIdIndex",
    () => import("./Migrations/194_ProviderThreadNativeIdIndex.ts"),
  ],
  [195, "ProviderTurnUsageIndex", () => import("./Migrations/195_ProviderTurnUsageIndex.ts")],
  [
    196,
    "PendingMergeBackTransferIndex",
    () => import("./Migrations/196_PendingMergeBackTransferIndex.ts"),
  ],
  [197, "RemoteDelegatedTaskIndex", () => import("./Migrations/197_RemoteDelegatedTaskIndex.ts")],
  [198, "TurnPlanningIndexes", () => import("./Migrations/198_TurnPlanningIndexes.ts")],
  [199, "LiveWindowReadIndexes", () => import("./Migrations/199_LiveWindowReadIndexes.ts")],
  [200, "TaskFolderBaseBranch", () => import("./Migrations/200_TaskFolderBaseBranch.ts")],
  [
    201,
    "DeletedThreadWorktreeIndex",
    () => import("./Migrations/201_DeletedThreadWorktreeIndex.ts"),
  ],
  [
    202,
    "PullRequestWatchCandidateIndex",
    () => import("./Migrations/202_PullRequestWatchCandidateIndex.ts"),
  ],
  [203, "RemoteResultIndex", () => import("./Migrations/203_RemoteResultIndex.ts")],
  [204, "HomeWidgets", () => import("./Migrations/204_HomeWidgets.ts")],
  [
    205,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/205_HomeWidgetInlineWorkOutput.ts"),
  ],
  [206, "AuthConnectDevices", () => import("./Migrations/206_AuthConnectDevices.ts")],
  [207, "AuthConnectDeniedRequests", () => import("./Migrations/207_AuthConnectDeniedRequests.ts")],
  [208, "AgentFeedback", () => import("./Migrations/208_AgentFeedback.ts")],
  [209, "AgentFeedbackErrorCode", () => import("./Migrations/209_AgentFeedbackErrorCode.ts")],
  [210, "GuestShareLookupIndex", () => import("./Migrations/210_GuestShareLookupIndex.ts")],
  [211, "DropColdPayloads", () => import("./Migrations/211_DropColdPayloads.ts")],
  [212, "AlignUpstreamSchema", () => import("./Migrations/212_AlignUpstreamSchema.ts")],
  [213, "DeletedThreadIndex", () => import("./Migrations/213_DeletedThreadIndex.ts")],
  [214, "RunProviderInstanceIndex", () => import("./Migrations/214_RunProviderInstanceIndex.ts")],
  [215, "WorkflowStepThreadIndexes", () => import("./Migrations/215_WorkflowStepThreadIndexes.ts")],
  [
    216,
    "ProviderAutoUpdateReleases",
    () => import("./Migrations/216_ProviderAutoUpdateReleases.ts"),
  ],
  [217, "ScheduledTaskCreatedFrom", () => import("./Migrations/217_ScheduledTaskCreatedFrom.ts")],
  [218, "ContextHandoffWindowIndex", () => import("./Migrations/218_ContextHandoffWindowIndex.ts")],
  [
    219,
    "ScopedMessageSearchThreadTriggers",
    () => import("./Migrations/219_ScopedMessageSearchThreadTriggers.ts"),
  ],
  [220, "RefreshEscapeSearchText", () => import("./Migrations/220_RefreshEscapeSearchText.ts")],
  [221, "WorkflowStepMessage", () => import("./Migrations/221_WorkflowStepMessage.ts")],
  [
    222,
    "DeletedThreadCleanupClaims",
    () => import("./Migrations/222_DeletedThreadCleanupClaims.ts"),
  ],
  [
    223,
    "LatestAuthoredMessageIndex",
    () => import("./Migrations/223_LatestAuthoredMessageIndex.ts"),
  ],
  [224, "FewerEventIndexWrites", () => import("./Migrations/224_FewerEventIndexWrites.ts")],
  [225, "ResumingMessageIndex", () => import("./Migrations/225_ResumingMessageIndex.ts")],
  [
    226,
    "RunningNativeSubagentIndex",
    () => import("./Migrations/226_RunningNativeSubagentIndex.ts"),
  ],
  [
    227,
    "RefreshMultilineInlineCodeSearchText",
    () => import("./Migrations/227_RefreshMultilineInlineCodeSearchText.ts"),
  ],
  [
    228,
    "SharedSessionSubagentIndexes",
    () => import("./Migrations/228_SharedSessionSubagentIndexes.ts"),
  ],
  [229, "LaunchNotices", () => import("./Migrations/229_LaunchNotices.ts")],
  [230, "SubagentThreadIndex", () => import("./Migrations/230_SubagentThreadIndex.ts")],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 62, 64, 66, 68, 69, 72, 73, 86, 87, 91, 92, 94, 97, 99, 100, 104, 120, 129, 133, 142, 151,
  155, 161, 162, 165, 171, 183, 191, 193, 195, 198, 205, 212, 220, 223, 224, 225, 227,
]);

// The newest migration that can outlast the fixed 30-minute deadline of older service launchers on
// a large database. Under one, a remote update refuses a large database with it pending. Move this
// to a newer migration that rebuilds indexes over every turn item, event, or message.
export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 171;

// Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
export const migrationPrefetchBytes = (availableBytes: number) => Math.floor(availableBytes * 0.75);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 128 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor(migrationPrefetchBytes(available()) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

const COLD_PAYLOADS_MIGRATION_ID = 163;
const DROP_COLD_PAYLOADS_MIGRATION_ID = 211;

const makeMigrationLoader = (throughId?: number): Migrator.Loader<never> =>
  Effect.succeed(
    migrationEntries
      .filter(([id]) => throughId === undefined || id <= throughId)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  );

const FIRST_V2_MIGRATION_ID = 55;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  const unknown = recorded.findLast(
    ({ id }) => id >= FIRST_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This Onicode build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const history =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: history !== recorded };
}

/**
 * Callers check the tag of Effect's error, so this extends it. The message says which build to
 * start, so the CLI prints it without a stack trace.
 */
class UnsupportedMigrationHistoryError extends Migrator.MigrationError {
  override get [CliError.userMessage]() {
    return this.message;
  }
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new UnsupportedMigrationHistoryError({
      kind: "BadState",
      message: result.reason,
    });
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return { latest: result.latest, preview: result.preview };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest: latestRecordedId, preview } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (preview || latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  yield* Effect.gen(function* () {
    const prefetch =
      latestRecordedId > 0 &&
      pending.some(([id]) => id === 171 || id === 205 || id === 183 || id === 224)
        ? yield* migrationPrefetch()
        : undefined;
    // Not one migration: 6 GB of restored history in a single transaction would double the disk use.
    const restoreCold =
      latestRecordedId >= COLD_PAYLOADS_MIGRATION_ID &&
      pending.some(([id]) => id === DROP_COLD_PAYLOADS_MIGRATION_ID);
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) || (index === 0 && (prefetch || restoreCold))
          ? { long: true }
          : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      if (index === 0 && prefetch) yield* prefetch;
      if (index === 0 && restoreCold) yield* restoreColdPayloads();
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
