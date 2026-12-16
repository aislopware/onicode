import { useAtomValue } from "@effect/atom-react";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";
import { createProfileSyncEnvironmentAtoms } from "@onicode/client-runtime/state/profile-sync";
import type { EnvironmentId, ProfileSyncStatus } from "@onicode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironments, type EnvironmentPresentation } from "./environments";
import { environmentPresentations } from "./presentation";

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

export const profileSyncMachineOverridesListAtom = environmentAtomList(
  "profile-sync:machine-overrides-list",
  (environmentId) => profileSyncEnvironment.machineOverrides({ environmentId, input: {} }),
);

/** Refreshes `status` and `members` queries for connected peers so stale peer caches never shadow a freshly reconciled roster. */
export function refreshProfileSyncPeerQueries(environmentIds: ReadonlyArray<EnvironmentId>): void {
  for (const environmentId of environmentIds) {
    appAtomRegistry.refresh(profileSyncEnvironment.status({ environmentId, input: {} }));
    appAtomRegistry.refresh(profileSyncEnvironment.members({ environmentId, input: {} }));
  }
}

const profileSyncApprovePermissionsFamily = Atom.family((cacheKey: string) => {
  const [ns, key, idsKey] = JSON.parse(cacheKey) as readonly [string, string, string];
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  return Atom.make((get): ReadonlyArray<boolean> =>
    ids.map((environmentId) =>
      get(profileSyncEnvironment.approve.permissionAtom(environmentId, { ns, key })),
    ),
  ).pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`profile-sync:approve-permissions:${cacheKey}`));
});

export function profileSyncApprovePermissionsAtom(
  idsKey: string,
  target: { readonly ns: string; readonly key: string },
) {
  return profileSyncApprovePermissionsFamily(JSON.stringify([target.ns, target.key, idsKey]));
}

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
      environment.connection.phase === "connected" && environment.serverConfig != null,
  );
  const capableIds = capableEnvironments.map((environment) => environment.environmentId);
  const statusResults = useAtomValue(profileSyncStatusesAtom(environmentIdsKey(capableIds)));
  const attentionResults = useAtomValue(
    profileSyncAttentionListAtom(environmentIdsKey(capableIds)),
  );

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
    const attentionResult = attentionResults[index];
    const hasLoadedAttention =
      attentionResult !== undefined && AsyncResult.isSuccess(attentionResult);
    const attentionItems = hasLoadedAttention ? attentionResult.value.items : [];
    // Exclude approval-kind and provider_sign_in attention items so counts never double-count.
    const nonDuplicateAttentionCount = hasLoadedAttention
      ? attentionItems.filter(
          (item) => item.kind !== "approval" && item.kind !== "provider_sign_in",
        ).length
      : Math.max(0, status.attentionCount - status.pendingApprovalCount);
    totalAttention += status.pendingApprovalCount + nonDuplicateAttentionCount;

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
