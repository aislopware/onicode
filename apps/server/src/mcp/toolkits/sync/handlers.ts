import { OrchestratorMcpFailure, type ProfileSyncError } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import * as ProfileSyncService from "../../../profileSync/ProfileSyncService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SyncToolkit } from "./tools.ts";

function mapProfileSyncError(error: ProfileSyncError): OrchestratorMcpFailure {
  switch (error.reason) {
    case "policy_denied":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.detail });
    case "invalid_input":
    case "invalid_signature":
    case "not_in_profile":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.detail });
    case "member_not_found":
    case "approval_not_found":
      return new OrchestratorMcpFailure({ code: "not_found", message: error.detail });
    case "already_in_profile":
    case "duplicate_environment":
    case "approval_mismatch":
    case "clock_ahead":
      return new OrchestratorMcpFailure({ code: "conflict", message: error.detail });
    default:
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail });
  }
}

export const layer = McpToolAccess.toLayer(SyncToolkit, {
  sync_status: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const sync = yield* ProfileSyncService.ProfileSyncService;
      return yield* sync.status().pipe(Effect.mapError(mapProfileSyncError));
    }),
  ),
  sync_members: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const sync = yield* ProfileSyncService.ProfileSyncService;
      const members = yield* sync.members().pipe(Effect.mapError(mapProfileSyncError));
      return { members: [...members] };
    }),
  ),
  sync_pending_approvals: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const sync = yield* ProfileSyncService.ProfileSyncService;
      const pendingApprovals = yield* sync
        .pendingApprovals()
        .pipe(Effect.mapError(mapProfileSyncError));
      return { pendingApprovals: [...pendingApprovals] };
    }),
  ),
  sync_reconcile: McpToolAccess.writes(
    () =>
      Effect.gen(function* () {
        const sync = yield* ProfileSyncService.ProfileSyncService;
        return yield* sync.reconcileNow().pipe(Effect.mapError(mapProfileSyncError));
      }),
    { linkedCallers: { refused: "reconcile this environment's profile sync" } },
  ),
});
