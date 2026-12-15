import { type EnvironmentId, type ProfileId, WS_METHODS } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentGuardedRpcQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

export interface EnvironmentProfileInfo {
  readonly profileId: ProfileId | null;
  readonly profileName: string | null;
  readonly memberCount: number;
  readonly machineOverrideCount: number;
  readonly syncCredentials: boolean;
}

/** Whether an environment supports cross-environment Profile Sync. */
export const offersProfileSync = (
  config:
    | { readonly environment: { readonly capabilities: { readonly profileSync?: boolean } } }
    | null
    | undefined,
): boolean => config?.environment.capabilities.profileSync === true;

/** Whether an environment serves the authenticated `/profile-sync/pipe` relay endpoint. */
export const offersProfilePipe = (
  config:
    | { readonly environment: { readonly capabilities: { readonly profilePipe?: boolean } } }
    | null
    | undefined,
): boolean => config?.environment.capabilities.profilePipe === true;

/**
 * Profile Sync, sticky repo bindings, workflow local trigger controls, and remote schedule
 * replicas per environment. Every mutating RPC is wrapped with `createEnvironmentRpcCommand`
 * so `permissionAtom` and `requiredScopes` stay aligned with `CLIENT_GUARDED_RPC_SCOPES`.
 */
export function createProfileSyncEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:profile-sync:status",
    tag: WS_METHODS.profileSyncStatus,
    staleTimeMs: 5_000,
  });
  const members = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:profile-sync:members",
    tag: WS_METHODS.profileSyncMembers,
    staleTimeMs: 10_000,
  });
  const pendingApprovals = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:profile-sync:pending-approvals",
    tag: WS_METHODS.profileSyncPendingApprovals,
    staleTimeMs: 5_000,
  });
  const attention = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:profile-sync:attention",
    tag: WS_METHODS.profileSyncAttention,
    staleTimeMs: 5_000,
  });
  const history = createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
    label: "environment-data:profile-sync:history",
    tag: WS_METHODS.profileSyncHistory,
    staleTimeMs: 0,
  });
  const machineOverrides = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:profile-sync:machine-overrides",
    tag: WS_METHODS.profileSyncListMachineOverrides,
    staleTimeMs: 5_000,
  });
  const repoBindings = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:repo-bindings:list",
    tag: WS_METHODS.repoBindingsList,
    staleTimeMs: 10_000,
  });
  const workflowControlState = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:workflows:control-state",
    tag: WS_METHODS.workflowsGetControlState,
    staleTimeMs: 5_000,
  });
  const remoteSchedules = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:scheduled-tasks:remote",
    tag: WS_METHODS.scheduledTasksListRemote,
    staleTimeMs: 10_000,
  });
  const memberDigests = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:profile-sync:member-digests",
    tag: WS_METHODS.profileSyncListMemberDigests,
    staleTimeMs: 10_000,
  });
  const memberExecTrust = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:profile-sync:member-exec-trust",
    tag: WS_METHODS.profileSyncListMemberExecTrust,
    staleTimeMs: 10_000,
  });
  const machineInstructions = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:profile-sync:machine-instructions",
    tag: WS_METHODS.profileSyncListMachineInstructions,
    staleTimeMs: 10_000,
  });

  // Derives each connected environment's active profileId; omit unsettled/failed entries so callers fall back to serverConfig.
  const environmentProfileIdMapFamily = Atom.family((key: string) => {
    const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
    return Atom.make((get): ReadonlyMap<EnvironmentId, ProfileId | null> => {
      const map = new Map<EnvironmentId, ProfileId | null>();
      for (const environmentId of environmentIds) {
        const result = get(status({ environmentId, input: {} }));
        if (AsyncResult.isSuccess(result)) {
          map.set(environmentId, result.value.profileId);
        }
      }
      return map;
    }).pipe(
      Atom.setIdleTTL(60_000),
      Atom.withLabel(`environment-data:profile-sync:profile-id-map:${key}`),
    );
  });

  const environmentProfileIdMapAtom = (environmentIds: ReadonlyArray<EnvironmentId>) =>
    environmentProfileIdMapFamily(JSON.stringify(Array.from(new Set(environmentIds)).sort()));

  const environmentProfileInfoMapFamily = Atom.family((key: string) => {
    const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
    return Atom.make((get): ReadonlyMap<EnvironmentId, EnvironmentProfileInfo> => {
      const map = new Map<EnvironmentId, EnvironmentProfileInfo>();
      for (const environmentId of environmentIds) {
        const result = get(status({ environmentId, input: {} }));
        if (AsyncResult.isSuccess(result)) {
          map.set(environmentId, {
            profileId: result.value.profileId,
            profileName: result.value.profileName,
            memberCount: result.value.memberCount,
            machineOverrideCount: result.value.machineOverrideCount ?? 0,
            syncCredentials: result.value.syncCredentials === true,
          });
        }
      }
      return map;
    }).pipe(
      Atom.setIdleTTL(60_000),
      Atom.withLabel(`environment-data:profile-sync:profile-info-map:${key}`),
    );
  });

  const environmentProfileInfoMapAtom = (environmentIds: ReadonlyArray<EnvironmentId>) =>
    environmentProfileInfoMapFamily(JSON.stringify(Array.from(new Set(environmentIds)).sort()));

  const refreshCore = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(status({ environmentId, input: {} }));
      registry.refresh(members({ environmentId, input: {} }));
      registry.refresh(pendingApprovals({ environmentId, input: {} }));
      registry.refresh(attention({ environmentId, input: {} }));
      registry.refresh(machineOverrides({ environmentId, input: {} }));
      registry.refresh(memberDigests({ environmentId, input: {} }));
      registry.refresh(memberExecTrust({ environmentId, input: {} }));
      registry.refresh(machineInstructions({ environmentId, input: {} }));
    });

  const refreshApprovals = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(status({ environmentId, input: {} }));
      registry.refresh(pendingApprovals({ environmentId, input: {} }));
      registry.refresh(attention({ environmentId, input: {} }));
    });

  const refreshOverrides = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(status({ environmentId, input: {} }));
      registry.refresh(machineOverrides({ environmentId, input: {} }));
    });

  const refreshRepoBindings = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(repoBindings({ environmentId, input: {} }));
    });

  return {
    status,
    members,
    pendingApprovals,
    attention,
    history,
    machineOverrides,
    repoBindings,
    workflowControlState,
    remoteSchedules,
    memberDigests,
    memberExecTrust,
    machineInstructions,
    profileSyncStatusAtom: status,
    profileSyncMembersAtom: members,
    profileSyncPendingApprovalsAtom: pendingApprovals,
    profileSyncAttentionAtom: attention,
    environmentProfileIdMapAtom,
    environmentProfileInfoMapAtom,

    reconcile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:reconcile",
      tag: WS_METHODS.profileSyncReconcile,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    offerRoute: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:offer-route",
      tag: WS_METHODS.profileSyncOfferRoute,
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:create",
      tag: WS_METHODS.profileSyncCreate,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    prepareJoin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:prepare-join",
      tag: WS_METHODS.profileSyncPrepareJoin,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    admit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:admit",
      tag: WS_METHODS.profileSyncAdmit,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    completeJoin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:complete-join",
      tag: WS_METHODS.profileSyncCompleteJoin,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    removeMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:remove-member",
      tag: WS_METHODS.profileSyncRemoveMember,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    leave: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:leave",
      tag: WS_METHODS.profileSyncLeave,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    resolveDispute: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:resolve-dispute",
      tag: WS_METHODS.profileSyncResolveDispute,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    startCleanEpoch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:start-clean-epoch",
      tag: WS_METHODS.profileSyncStartCleanEpoch,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    approve: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:approve",
      tag: WS_METHODS.profileSyncApprove,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.ns, input.key]),
      },
      onSuccess: ({ environmentId }, registry) => refreshApprovals(registry, environmentId),
    }),
    approveBatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:approve-batch",
      tag: WS_METHODS.profileSyncApproveBatch,
      onSuccess: ({ environmentId }, registry) => refreshApprovals(registry, environmentId),
    }),
    rejectApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:reject-approval",
      tag: WS_METHODS.profileSyncRejectApproval,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.ns, input.key]),
      },
      onSuccess: ({ environmentId }, registry) => refreshApprovals(registry, environmentId),
    }),
    rejectBatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:reject-batch",
      tag: WS_METHODS.profileSyncRejectBatch,
      onSuccess: ({ environmentId }, registry) => refreshApprovals(registry, environmentId),
    }),
    trustSkillOrigin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:trust-skill-origin",
      tag: WS_METHODS.profileSyncTrustSkillOrigin,
      onSuccess: ({ environmentId }, registry) => refreshApprovals(registry, environmentId),
    }),
    setMemberExecTrust: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:set-member-exec-trust",
      tag: WS_METHODS.profileSyncSetMemberExecTrust,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(memberExecTrust({ environmentId, input: {} }));
        }).pipe(Effect.andThen(refreshApprovals(registry, environmentId))),
    }),
    rollbackSkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:rollback-skill",
      tag: WS_METHODS.profileSyncRollbackSkill,
      onSuccess: ({ environmentId }, registry) => refreshApprovals(registry, environmentId),
    }),
    revertEntry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:revert-entry",
      tag: WS_METHODS.profileSyncRevertEntry,
      onSuccess: ({ environmentId }, registry) => refreshApprovals(registry, environmentId),
    }),
    discardFutureEntry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:discard-future-entry",
      tag: WS_METHODS.profileSyncDiscardFutureEntry,
      onSuccess: ({ environmentId }, registry) => refreshApprovals(registry, environmentId),
    }),
    setMachineOverride: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:set-machine-override",
      tag: WS_METHODS.profileSyncSetMachineOverride,
      onSuccess: ({ environmentId }, registry) => refreshOverrides(registry, environmentId),
    }),
    resetToShared: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:reset-to-shared",
      tag: WS_METHODS.profileSyncResetToShared,
      onSuccess: ({ environmentId }, registry) => refreshOverrides(registry, environmentId),
    }),
    resetAllToShared: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:reset-all-to-shared",
      tag: WS_METHODS.profileSyncResetAllToShared,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    setCredentialSync: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:set-credential-sync",
      tag: WS_METHODS.profileSyncSetCredentialSync,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    readClientPrefs: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:read-client-prefs",
      tag: WS_METHODS.profileSyncReadClientPrefs,
    }),
    writeClientPrefs: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:write-client-prefs",
      tag: WS_METHODS.profileSyncWriteClientPrefs,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
        }),
    }),
    readClientPrefsV2: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:read-client-prefs-v2",
      tag: WS_METHODS.profileSyncReadClientPrefsV2,
    }),
    writeClientPrefsV2: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:write-client-prefs-v2",
      tag: WS_METHODS.profileSyncWriteClientPrefsV2,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
        }),
    }),
    vouchClientSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:vouch-client-session",
      tag: WS_METHODS.profileSyncVouchClientSession,
    }),
    configureRelay: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:configure-relay",
      tag: WS_METHODS.profileSyncConfigureRelay,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    exportBackup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:export-backup",
      tag: WS_METHODS.profileSyncExportBackup,
    }),
    importBackup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:profile-sync:import-backup",
      tag: WS_METHODS.profileSyncImportBackup,
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
    bindRepo: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:repo-bindings:bind",
      tag: WS_METHODS.repoBindingsBind,
      onSuccess: ({ environmentId }, registry) => refreshRepoBindings(registry, environmentId),
    }),
    unlinkRepo: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:repo-bindings:unlink",
      tag: WS_METHODS.repoBindingsUnlink,
      onSuccess: ({ environmentId }, registry) => refreshRepoBindings(registry, environmentId),
    }),
    setWorkflowTriggersEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workflows:set-triggers-enabled",
      tag: WS_METHODS.workflowsSetTriggersEnabled,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.workflowName]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            workflowControlState({
              environmentId,
              input: { workflowName: input.workflowName },
            }),
          );
        }),
    }),
    clearWorkflowTriggerQuarantine: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workflows:clear-trigger-quarantine",
      tag: WS_METHODS.workflowsClearTriggerQuarantine,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
      onSuccess: ({ environmentId }, registry) => refreshCore(registry, environmentId),
    }),
  };
}
