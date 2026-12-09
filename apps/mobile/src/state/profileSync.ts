import { useAtomValue } from "@effect/atom-react";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";
import {
  createProfileSyncEnvironmentAtoms,
  offersProfilePipe,
  offersProfileSync,
} from "@onicode/client-runtime/state/profile-sync";
import type { EnvironmentId, ProfileSyncStatus } from "@onicode/contracts";
import { AsyncResult } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments, type EnvironmentPresentation } from "./environments";
import { environmentPresentations } from "./presentation";

export { offersProfilePipe, offersProfileSync };

export const profileSyncEnvironment = createProfileSyncEnvironmentAtoms(connectionAtomRuntime);

export const profileSyncStatusesAtom = environmentAtomList(
  "profile-sync:statuses",
  (environmentId) => profileSyncEnvironment.status({ environmentId, input: {} }),
);

export const profileSyncPendingApprovalsListAtom = environmentAtomList(
  "profile-sync:pending-approvals-list",
  (environmentId) => profileSyncEnvironment.pendingApprovals({ environmentId, input: {} }),
);

export const profileSyncAttentionListAtom = environmentAtomList(
  "profile-sync:attention-list",
  (environmentId) => profileSyncEnvironment.attention({ environmentId, input: {} }),
);

export const profileSyncMembersListAtom = environmentAtomList(
  "profile-sync:members-list",
  (environmentId) => profileSyncEnvironment.members({ environmentId, input: {} }),
);

export const profileSyncApprovePermissionsAtom = environmentAtomList(
  "profile-sync:approve-permissions",
  (environmentId) => profileSyncEnvironment.approve.permissionAtom(environmentId),
);

export interface ProfileSyncFleetSummary {
  readonly capableEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly joinedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly statusByEnvironment: ReadonlyMap<EnvironmentId, ProfileSyncStatus>;
  readonly totalPendingApprovals: number;
  readonly totalAttention: number;
  readonly totalProviderSignIns: number;
  readonly totalBadgeCount: number;
  readonly primaryProfileName: string | null;
  readonly hasClockWarning: boolean;
}

/** Aggregated Profile Sync status and attention counts across connected environments. */
export function useProfileSyncFleetSummary(): ProfileSyncFleetSummary {
  const { environments } = useEnvironments();
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const capableEnvironments = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && offersProfileSync(environment.serverConfig),
  );
  const capableIds = capableEnvironments.map((environment) => environment.environmentId);
  const statusResults = useAtomValue(profileSyncStatusesAtom(environmentIdsKey(capableIds)));

  const statusByEnvironment = new Map<EnvironmentId, ProfileSyncStatus>();
  const joinedEnvironments: EnvironmentPresentation[] = [];
  let totalPendingApprovals = 0;
  let totalAttention = 0;
  let totalProviderSignIns = 0;
  let primaryProfileName: string | null = null;
  let hasClockWarning = false;

  for (let index = 0; index < capableEnvironments.length; index += 1) {
    const environment = capableEnvironments[index]!;
    const result = statusResults[index];
    if (result === undefined || !AsyncResult.isSuccess(result)) continue;
    const status = result.value;
    statusByEnvironment.set(environment.environmentId, status);
    if (status.profileId === null) continue;
    joinedEnvironments.push(environment);
    if (primaryProfileName === null && status.profileName !== null) {
      primaryProfileName = status.profileName;
    }
    if (status.clockState !== "ok") {
      hasClockWarning = true;
    }
    totalPendingApprovals += status.pendingApprovalCount;
    totalAttention += Math.max(status.attentionCount, status.pendingApprovalCount);

    const providers = providersByEnvironment.get(environment.environmentId) ?? [];
    for (const provider of providers) {
      if (
        provider.enabled &&
        provider.installed &&
        provider.setup?.canAuthenticate === true &&
        provider.auth.status !== "authenticated"
      ) {
        totalProviderSignIns += 1;
      }
    }
  }

  return {
    capableEnvironments,
    joinedEnvironments,
    statusByEnvironment,
    totalPendingApprovals,
    totalAttention,
    totalProviderSignIns,
    totalBadgeCount: totalAttention + totalProviderSignIns,
    primaryProfileName,
    hasClockWarning,
  };
}
