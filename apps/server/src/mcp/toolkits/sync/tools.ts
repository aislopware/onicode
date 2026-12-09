import {
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProfileSyncMemberSummary,
  ProfileSyncPendingApproval,
  ProfileSyncStatus,
} from "@onicode/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProfileSyncService from "../../../profileSync/ProfileSyncService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProfileSyncService.ProfileSyncService,
  ],
};

const SyncStatusTool = Tool.make("sync_status", {
  ...shared,
  description:
    "Read this environment's cross-environment Profile Sync status, member counts, pending approval count, clock state, and relay summary.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: ProfileSyncStatus,
})
  .annotate(Tool.Title, "Read profile sync status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SyncMembersTool = Tool.make("sync_members", {
  ...shared,
  description:
    "List all members in this environment's Sync Profile, including status, platform, connection state, and last sync timestamp.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: Schema.Struct({
    members: Schema.Array(ProfileSyncMemberSummary),
  }),
})
  .annotate(Tool.Title, "List profile sync members")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SyncPendingApprovalsTool = Tool.make("sync_pending_approvals", {
  ...shared,
  description:
    "Read metadata for pending synced Class B execution approvals (MCP servers, skills, plugins, workflows, endpoints). Read-only: humans must approve or reject items in the Onicode UI.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: Schema.Struct({
    pendingApprovals: Schema.Array(ProfileSyncPendingApproval),
  }),
})
  .annotate(Tool.Title, "List pending sync approvals")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SyncReconcileTool = Tool.make("sync_reconcile", {
  ...shared,
  description:
    "Trigger an immediate Profile Sync reconciliation with active peers and any configured encrypted relay, then project ready updates locally.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: Schema.Struct({
    syncedPeers: NonNegativeInt,
    mergedEntries: NonNegativeInt,
    relayPulledEntries: NonNegativeInt,
    relayPushed: Schema.Boolean,
    appliedCount: NonNegativeInt,
    pendingApprovalCount: NonNegativeInt,
  }),
})
  .annotate(Tool.Title, "Reconcile profile sync")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

// Security invariant: expose strictly read-only inspection plus reconcile trigger — never approvals or membership writes.
export const SyncToolkit = Toolkit.make(
  SyncStatusTool,
  SyncMembersTool,
  SyncPendingApprovalsTool,
  SyncReconcileTool,
);
