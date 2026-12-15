import { useAtomValue } from "@effect/atom-react";
import { issueWebSocketTicketWithFallback } from "@onicode/client-runtime/authorization";
import { environmentEndpointUrl } from "@onicode/client-runtime/environment";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";
import { executeAuthenticatedEnvironmentHttpRequest } from "@onicode/client-runtime/state/environmentHttpAuth";
import {
  createProfileSyncEnvironmentAtoms,
  offersProfilePipe,
  offersProfileSync,
} from "@onicode/client-runtime/state/profile-sync";
import {
  createSecretProvidersEnvironmentAtoms,
  offersSecretProviderLifecycle,
} from "@onicode/client-runtime/state/secret-providers";
import { createEnvironmentCommand, runAtomCommand } from "@onicode/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ProfileMemberId,
  type ProfileSyncAttentionItem,
  type ProfileSyncMemberSummary,
  type ProfileSyncPendingApproval,
  type ProfileSyncStatus,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironments } from "./environments";
import { environmentSession } from "./session";

export { offersProfilePipe, offersProfileSync, offersSecretProviderLifecycle };

export const profileSyncEnvironment = createProfileSyncEnvironmentAtoms(connectionAtomRuntime);
export const secretProvidersEnvironment =
  createSecretProvidersEnvironmentAtoms(connectionAtomRuntime);

export const profileSyncStatusesAtom = environmentAtomList(
  "web-profile-sync:statuses",
  (environmentId) => profileSyncEnvironment.status({ environmentId, input: {} }),
);

export const profileSyncMembersListAtom = environmentAtomList(
  "web-profile-sync:members-list",
  (environmentId) => profileSyncEnvironment.members({ environmentId, input: {} }),
);

const profileSyncPendingApprovalsListAtom = environmentAtomList(
  "web-profile-sync:pending-approvals-list",
  (environmentId) => profileSyncEnvironment.pendingApprovals({ environmentId, input: {} }),
);

const profileSyncAttentionListAtom = environmentAtomList(
  "web-profile-sync:attention-list",
  (environmentId) => profileSyncEnvironment.attention({ environmentId, input: {} }),
);

export const repoBindingsListAtom = environmentAtomList(
  "web-profile-sync:repo-bindings-list",
  (environmentId) => profileSyncEnvironment.repoBindings({ environmentId, input: {} }),
);

export const profileSyncMachineOverridesListAtom = environmentAtomList(
  "web-profile-sync:machine-overrides-list",
  (environmentId) => profileSyncEnvironment.machineOverrides({ environmentId, input: {} }),
);

export function useHasJoinedSyncProfile(): boolean {
  const { environments } = useEnvironments();
  const syncEnvs = environments.filter(
    (environment) =>
      environment.connection?.phase === "connected" && offersProfileSync(environment.serverConfig),
  );
  const profileIds = useAtomValue(
    profileSyncEnvironment.environmentProfileIdMapAtom(
      syncEnvs.map((environment) => environment.environmentId),
    ),
  );
  return syncEnvs.some((environment) => {
    const profileId = profileIds.has(environment.environmentId)
      ? (profileIds.get(environment.environmentId) ?? null)
      : (environment.serverConfig?.profileId ?? null);
    return profileId !== null;
  });
}

export interface EnvironmentAttentionBucket {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: ProfileSyncStatus | null;
  readonly approvals: ReadonlyArray<ProfileSyncPendingApproval>;
  readonly attention: ReadonlyArray<ProfileSyncAttentionItem>;
  readonly totalCount: number;
  readonly hasCritical: boolean;
}

const CRITICAL_ATTENTION_KINDS = new Set([
  "duplicate_replica",
  "mutual_removal",
  "clock_ahead",
  "clock_behind",
  "future_clock",
  "workflow_triggers_quarantined",
]);

export function useProfileSyncAttentionSummary(): {
  readonly buckets: ReadonlyArray<EnvironmentAttentionBucket>;
  readonly joinedEnvironments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly primaryJoinedStatus?: ProfileSyncStatus | null;
  readonly primaryJoinedMembers?: ReadonlyArray<ProfileSyncMemberSummary>;
  readonly totalCount: number;
  readonly pendingApprovalCount: number;
  readonly hasCritical: boolean;
} {
  const { environments } = useEnvironments();
  const eligible = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && offersProfileSync(environment.serverConfig),
  );
  const key = environmentIdsKey(eligible.map((entry) => entry.environmentId));
  const statuses = useAtomValue(profileSyncStatusesAtom(key));
  const membersLists = useAtomValue(profileSyncMembersListAtom(key));
  const approvalsLists = useAtomValue(profileSyncPendingApprovalsListAtom(key));
  const attentionLists = useAtomValue(profileSyncAttentionListAtom(key));

  const buckets: EnvironmentAttentionBucket[] = [];
  const joinedEnvironments: Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }> = [];
  let primaryJoinedStatus: ProfileSyncStatus | null = null;
  let primaryJoinedMembers: ReadonlyArray<ProfileSyncMemberSummary> = [];
  let totalCount = 0;
  let pendingApprovalCount = 0;
  let hasCritical = false;

  for (let index = 0; index < eligible.length; index += 1) {
    const env = eligible[index]!;
    const statusResult = statuses[index];
    const membersResult = membersLists[index];
    const approvalsResult = approvalsLists[index];
    const attentionResult = attentionLists[index];
    const status = statusResult ? AsyncResult.getOrElse(statusResult, () => null) : null;
    if (primaryJoinedStatus === null && status !== null && status.profileId !== null) {
      primaryJoinedStatus = status;
      primaryJoinedMembers = membersResult
        ? (AsyncResult.getOrElse(membersResult, () => null)?.members ?? [])
        : [];
    }
    const isJoined =
      statusResult !== undefined && AsyncResult.isSuccess(statusResult)
        ? statusResult.value.profileId !== null
        : (env.serverConfig?.profileId ?? null) !== null;
    if (isJoined) {
      joinedEnvironments.push({ environmentId: env.environmentId, label: env.label });
    }
    const approvals = approvalsResult
      ? (AsyncResult.getOrElse(approvalsResult, () => null)?.approvals ?? [])
      : [];
    const attention = attentionResult
      ? (AsyncResult.getOrElse(attentionResult, () => null)?.items ?? [])
      : [];
    // Filter out approval-kind attention items when already listed in pendingApprovals so counts never double.
    const nonApprovalAttention = attention.filter((item) => item.kind !== "approval");
    const count = approvals.length + nonApprovalAttention.length;
    const critical =
      status?.clockState === "ahead" ||
      status?.clockState === "behind_suspected" ||
      nonApprovalAttention.some((item) => CRITICAL_ATTENTION_KINDS.has(item.kind));

    if (count > 0 || critical) {
      buckets.push({
        environmentId: env.environmentId,
        label: env.label,
        status,
        approvals,
        attention: nonApprovalAttention,
        totalCount: count,
        hasCritical: critical,
      });
    }
    totalCount += count;
    pendingApprovalCount += approvals.length;
    if (critical) hasCritical = true;
  }

  return {
    buckets,
    joinedEnvironments,
    primaryJoinedStatus,
    primaryJoinedMembers,
    totalCount,
    pendingApprovalCount,
    hasCritical,
  };
}

const PIPE_TICKET_TIMEOUT_MS = 8_000;

const mintProfilePipeUrlCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-profile-sync:mint-pipe-url",
  execute: Effect.fn("web.profileSync.mintPipeUrl")(
    function* (
      input: { readonly peerMemberId: ProfileMemberId },
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
    ) {
      const prepared = Option.getOrNull(
        registry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return null;
      const ticket = yield* issueWebSocketTicketWithFallback("profile-pipe", (use) =>
        executeAuthenticatedEnvironmentHttpRequest({
          prepared,
          group: "auth",
          method: "POST",
          url: (urls) =>
            use === undefined
              ? urls.webSocketTicket()
              : urls.webSocketTicketFor({ params: { use } }),
          timeoutMs: PIPE_TICKET_TIMEOUT_MS,
          request: ({ client, headers }) =>
            use === undefined
              ? client.webSocketTicket({ headers })
              : client.webSocketTicketFor({ headers, params: { use } }),
        }),
      );
      const url = new URL(
        environmentEndpointUrl(prepared.httpBaseUrl, "/profile-sync/pipe").replace(/^http/, "ws"),
      );
      url.searchParams.set("peerMemberId", input.peerMemberId);
      url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
      return url.toString();
    },
    Effect.orElseSucceed(() => null),
  ),
});

/** Mints a short-lived `profile-pipe` WebSocket URL for connecting two same-profile servers through Desktop. */
export async function mintProfilePipeWebSocketUrl(
  environmentId: EnvironmentId,
  peerMemberId: ProfileMemberId,
): Promise<string | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mintProfilePipeUrlCommand,
    { environmentId, input: { peerMemberId } },
    { reportFailure: false },
  );
  return AsyncResult.isSuccess(result) ? result.value : null;
}
