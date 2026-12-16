import { useAtomValue } from "@effect/atom-react";
import {
  computeFleetDriftSummary,
  createPendingAlwaysOnStore,
  resolveMemberAlwaysOnState,
  type ResolvedMemberAlwaysOnState,
} from "@onicode/client-runtime/state/profileSyncHealth";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import {
  managedCapabilityDenial,
  type EnvironmentId,
  type ProfileMemberId,
  type ProfileRelayConfig,
  type ProfileSyncMemberSummary,
  type ProfileSyncRemoveMemberResult,
  type ProfileSyncStatus,
  type ProjectId,
  type RepoBindingRecord,
} from "@onicode/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloudIcon,
  DownloadIcon,
  FolderGit2Icon,
  FolderOpenIcon,
  HardDriveIcon,
  KeyRoundIcon,
  Link2Icon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ServerIcon,
  ShieldCheckIcon,
  Trash2Icon,
  TriangleAlertIcon,
  Unlink2Icon,
  UploadIcon,
  UserRoundXIcon,
} from "~/icons";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { readLocalApi } from "../../localApi";
import {
  clientPrefMigrationBannerAtom,
  dismissClientPrefMigrationBanner,
  resetAllClientDeviceOverrides,
  undoClientPrefMigration,
} from "../../state/clientPrefsSync";
import { useProjects } from "../../state/entities";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../state/environments";
import {
  profileSyncEnvironment,
  profileSyncMachineOverridesListAtom,
  profileSyncMembersListAtom,
  profileSyncStatusesAtom,
  refreshProfileSyncPeerQueries,
  useProfileSyncAttentionSummary,
} from "../../state/profileSync";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { NeedsAttentionPanel, UnboundRepoSyncBanner } from "../profileSync/NeedsAttentionPanel";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Tabs, TabsList, TabsTab } from "../ui/tabs";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import {
  admittedChildrenOf,
  deriveProfileSyncBannerState,
  deriveProfileSyncHealth,
  downloadEncryptedProfileBackup,
  humanizeMachineOverrideKey,
  inferMemberTransport,
  parseRepoPromptAttention,
  readFileAsBase64,
  type MemberTransportKind,
} from "./SyncedMachinesSettings.logic";

type SyncSettingsTab = "machines" | "attention" | "relay" | "repos";

export function SyncedMachinesSettings({
  initialTab = "machines",
  tab: controlledTab,
  onTabChange: onControlledTabChange,
}: {
  readonly initialTab?: SyncSettingsTab;
  readonly tab?: SyncSettingsTab;
  readonly onTabChange?: (tab: SyncSettingsTab) => void;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const syncEnvironments = environments.filter(
    (env) => env.connection.phase === "connected" && env.serverConfig !== null,
  );
  const profileIds = useAtomValue(
    profileSyncEnvironment.environmentProfileIdMapAtom(
      syncEnvironments.map((env) => env.environmentId),
    ),
  );
  const profileIdOf = (env: EnvironmentPresentation) =>
    profileIds.has(env.environmentId)
      ? (profileIds.get(env.environmentId) ?? null)
      : (env.serverConfig?.profileId ?? null);
  const distinctProfileIds = new Set(
    syncEnvironments.map(profileIdOf).filter((id): id is NonNullable<typeof id> => id !== null),
  );
  // Show a selector only if there are multiple distinct profiles or no active profile yet.
  const showEnvironmentPicker =
    syncEnvironments.length > 1 && (distinctProfileIds.size > 1 || distinctProfileIds.size === 0);
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const primaryJoinedEnv =
    syncEnvironments.find(
      (env) => env.environmentId === primaryEnvironmentId && profileIdOf(env) !== null,
    ) ?? syncEnvironments.find((env) => profileIdOf(env) !== null);
  const activeEnvironment =
    syncEnvironments.find((env) => env.environmentId === selectedEnvId) ??
    primaryJoinedEnv ??
    syncEnvironments.find((env) => env.environmentId === primaryEnvironmentId) ??
    syncEnvironments[0] ??
    null;
  const [uncontrolledTab, setUncontrolledTab] = useState<SyncSettingsTab>(initialTab);
  const [prevInitialTab, setPrevInitialTab] = useState<SyncSettingsTab>(initialTab);
  if (initialTab !== prevInitialTab) {
    setPrevInitialTab(initialTab);
    setUncontrolledTab(initialTab);
  }
  const tab = controlledTab ?? uncontrolledTab;
  const handleTabChange = (next: SyncSettingsTab) => {
    if (onControlledTabChange) {
      onControlledTabChange(next);
    } else {
      setUncontrolledTab(next);
    }
  };
  const attentionSummary = useProfileSyncAttentionSummary();

  return (
    <SettingsPageContainer>
      {activeEnvironment === null ? (
        <SettingsSection
          id="synced-machines"
          title={gt`Synced machines`}
          description={gt`Sync settings, providers, instructions, memory, and approved capabilities across your machines with end-to-end signed ledgers.`}
        >
          <SettingsRow
            title={<T>No supporting environment connected</T>}
            description={
              <T>
                Connect an Onicode server that supports Profile Sync to create or join a sync
                profile.
              </T>
            }
          />
        </SettingsSection>
      ) : (
        <SyncedMachinesBody
          key={activeEnvironment.environmentId}
          environment={activeEnvironment}
          allSyncEnvironments={syncEnvironments}
          showEnvironmentPicker={showEnvironmentPicker}
          onSelectEnvironment={setSelectedEnvId}
          tab={tab}
          onTabChange={handleTabChange}
          totalAttentionCount={attentionSummary.totalCount}
        />
      )}
    </SettingsPageContainer>
  );
}

function SyncedMachinesBody({
  environment,
  allSyncEnvironments,
  showEnvironmentPicker,
  onSelectEnvironment,
  tab,
  onTabChange,
  totalAttentionCount,
}: {
  readonly environment: EnvironmentPresentation;
  readonly allSyncEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly showEnvironmentPicker: boolean;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
  readonly tab: SyncSettingsTab;
  readonly onTabChange: (tab: SyncSettingsTab) => void;
  readonly totalAttentionCount: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const environmentId = environment.environmentId;

  const statusQuery = useEnvironmentQuery(
    profileSyncEnvironment.status({ environmentId, input: {} }),
    messages,
  );
  const membersQuery = useEnvironmentQuery(
    profileSyncEnvironment.members({ environmentId, input: {} }),
    messages,
  );
  const attentionQuery = useEnvironmentQuery(
    profileSyncEnvironment.attention({ environmentId, input: {} }),
    messages,
  );
  const repoBindingsQuery = useEnvironmentQuery(
    profileSyncEnvironment.repoBindings({ environmentId, input: {} }),
    messages,
  );
  const memberDigestsQuery = useEnvironmentQuery(
    profileSyncEnvironment.memberDigests({ environmentId, input: {} }),
    messages,
  );
  const memberExecTrustQuery = useEnvironmentQuery(
    profileSyncEnvironment.memberExecTrust({ environmentId, input: {} }),
    messages,
  );

  const canCreate = useAtomValue(profileSyncEnvironment.create.permissionAtom(environmentId));
  const canReconcile = useAtomValue(profileSyncEnvironment.reconcile.permissionAtom(environmentId));
  const canLeave = useAtomValue(profileSyncEnvironment.leave.permissionAtom(environmentId));
  const canRemoveMember = useAtomValue(
    profileSyncEnvironment.removeMember.permissionAtom(environmentId),
  );
  const canStartCleanEpoch = useAtomValue(
    profileSyncEnvironment.startCleanEpoch.permissionAtom(environmentId),
  );
  const canConfigureRelay = useAtomValue(
    profileSyncEnvironment.configureRelay.permissionAtom(environmentId),
  );
  const canExportBackup = useAtomValue(
    profileSyncEnvironment.exportBackup.permissionAtom(environmentId),
  );
  const canImportBackup = useAtomValue(
    profileSyncEnvironment.importBackup.permissionAtom(environmentId),
  );
  const canSetCredentialSync = useAtomValue(
    profileSyncEnvironment.setCredentialSync.permissionAtom(environmentId),
  );
  const canResetAllToShared = useAtomValue(
    profileSyncEnvironment.resetAllToShared.permissionAtom(environmentId),
  );
  const canGrantMemberExecTrust = useAtomValue(
    profileSyncEnvironment.setMemberExecTrust.permissionAtom(environmentId, { enabled: true }),
  );
  const canRevokeMemberExecTrust = useAtomValue(
    profileSyncEnvironment.setMemberExecTrust.permissionAtom(environmentId, { enabled: false }),
  );

  const reconcileCommand = useAtomCommand(profileSyncEnvironment.reconcile, {
    reportFailure: false,
  });
  const createCommand = useAtomCommand(profileSyncEnvironment.create, { reportFailure: false });
  const prepareJoinCommand = useAtomCommand(profileSyncEnvironment.prepareJoin, {
    reportFailure: false,
  });
  const admitCommand = useAtomCommand(profileSyncEnvironment.admit, { reportFailure: false });
  const completeJoinCommand = useAtomCommand(profileSyncEnvironment.completeJoin, {
    reportFailure: false,
  });
  const leaveCommand = useAtomCommand(profileSyncEnvironment.leave, { reportFailure: false });
  const startCleanEpochCommand = useAtomCommand(profileSyncEnvironment.startCleanEpoch, {
    reportFailure: false,
  });
  const setCredentialSyncCommand = useAtomCommand(profileSyncEnvironment.setCredentialSync, {
    reportFailure: false,
  });
  const setAlwaysOnCommand = useAtomCommand(profileSyncEnvironment.setAlwaysOn, {
    reportFailure: false,
  });
  const resetAllToSharedCommand = useAtomCommand(profileSyncEnvironment.resetAllToShared, {
    reportFailure: false,
  });
  const resetToSharedCommand = useAtomCommand(profileSyncEnvironment.resetToShared, {
    reportFailure: false,
  });
  const setMemberExecTrustCommand = useAtomCommand(profileSyncEnvironment.setMemberExecTrust, {
    reportFailure: false,
  });

  const [reconciling, setReconciling] = useState(false);
  const [createProfileName, setCreateProfileName] = useState("Personal");
  const [createAlwaysOn, setCreateAlwaysOn] = useState<boolean | undefined>(undefined);
  const effectiveCreateAlwaysOn =
    createAlwaysOn ?? environment.serverConfig?.environment.alwaysOn === true;
  const [createSyncCredentials, setCreateSyncCredentials] = useState(true);
  const [createExtraMachines, setCreateExtraMachines] = useState<ReadonlySet<EnvironmentId>>(
    () =>
      new Set(
        allSyncEnvironments
          .filter((env) => env.environmentId !== environmentId)
          .map((env) => env.environmentId),
      ),
  );
  const [creating, setCreating] = useState(false);
  const [togglingCredentials, setTogglingCredentials] = useState(false);
  const [resettingEnvIds, setResettingEnvIds] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );
  const [showRemovedMembers, setShowRemovedMembers] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [joinWizardOpen, setJoinWizardOpen] = useState(false);
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [removingMember, setRemovingMember] = useState<ProfileSyncMemberSummary | null>(null);
  const [cleanEpochOpen, setCleanEpochOpen] = useState(false);
  const [startingCleanEpoch, setStartingCleanEpoch] = useState(false);
  const [togglingTrustMemberIds, setTogglingTrustMemberIds] = useState<
    ReadonlySet<ProfileMemberId>
  >(() => new Set());
  const [togglingAlwaysOnMemberIds, setTogglingAlwaysOnMemberIds] = useState<
    ReadonlySet<ProfileMemberId>
  >(() => new Set());
  const [alwaysOnStore] = useState(createPendingAlwaysOnStore);
  const optimisticAlwaysOnByMember = useSyncExternalStore(
    alwaysOnStore.subscribe,
    alwaysOnStore.getSnapshot,
    alwaysOnStore.getSnapshot,
  );
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- disposes pending optimistic always-on fallback timers on unmount
  useEffect(() => {
    alwaysOnStore.activate();
    return () => {
      alwaysOnStore.dispose();
    };
  }, [alwaysOnStore]);
  const [recentJoinLabels, setRecentJoinLabels] = useState<ReadonlyArray<string>>([]);
  const [credBannerDismissedProfileId, setCredBannerDismissedProfileId] = useState<string | null>(
    () => {
      try {
        return typeof window !== "undefined"
          ? window.localStorage.getItem("onicode:sync-cred-optin-dismissed:v1")
          : null;
      } catch {
        return null;
      }
    },
  );
  const [migrationBusy, setMigrationBusy] = useState(false);
  const clientPrefMigration = useAtomValue(clientPrefMigrationBannerAtom);

  const status = statusQuery.data;
  const members = membersQuery.data?.members ?? [];
  const inProfile = status !== null && status.profileId !== null;
  const connectedEnvIds = new Set(allSyncEnvironments.map((env) => env.environmentId));
  const envById = new Map(allSyncEnvironments.map((env) => [env.environmentId, env]));
  const activeMembers = members.filter((member) => member.status !== "removed");
  const removedMembers = members.filter((member) => member.status === "removed");
  const connectedMemberEnvIds = [
    ...new Set(
      activeMembers
        .filter((member) => connectedEnvIds.has(member.environmentId))
        .map((member) => member.environmentId),
    ),
  ];
  const connectedMemberEnvIdsKey = environmentIdsKey(connectedMemberEnvIds);
  const machineOverridesResults = useAtomValue(
    profileSyncMachineOverridesListAtom(connectedMemberEnvIdsKey),
  );
  const connectedStatusResults = useAtomValue(profileSyncStatusesAtom(connectedMemberEnvIdsKey));
  const connectedMembersResults = useAtomValue(
    profileSyncMembersListAtom(connectedMemberEnvIdsKey),
  );
  const peerStatusByEnvironment = new Map<EnvironmentId, ProfileSyncStatus>();
  const selfAlwaysOnByMemberId = new Map<ProfileMemberId, boolean>();
  const overridesByEnvironment = new Map<
    EnvironmentId,
    ReadonlyArray<{ readonly ns: string; readonly key: string; readonly setAt: string }>
  >();
  for (let index = 0; index < connectedMemberEnvIds.length; index += 1) {
    const envId = connectedMemberEnvIds[index]!;
    const result = machineOverridesResults[index];
    const list = result ? AsyncResult.getOrElse(result, () => null)?.overrides : undefined;
    if (list !== undefined) {
      overridesByEnvironment.set(envId, list);
    }
    const statusResult = connectedStatusResults[index];
    const peerStatus = statusResult ? AsyncResult.getOrElse(statusResult, () => null) : null;
    if (peerStatus !== null) {
      peerStatusByEnvironment.set(envId, peerStatus);
    }
    const membersResult = connectedMembersResults[index];
    const peerMembers = membersResult
      ? AsyncResult.getOrElse(membersResult, () => null)?.members
      : undefined;
    const peerSelf = peerMembers?.find((entry) => entry.isSelf);
    if (
      peerSelf !== undefined &&
      peerStatus !== null &&
      status?.profileId != null &&
      peerStatus.profileId === status.profileId &&
      peerStatus.memberId === peerSelf.memberId
    ) {
      selfAlwaysOnByMemberId.set(peerSelf.memberId, peerSelf.alwaysOn);
    }
  }
  const resolvedAlwaysOnByMemberId = new Map<ProfileMemberId, ResolvedMemberAlwaysOnState>();
  const convergedAlwaysOnList: Array<readonly [ProfileMemberId, symbol]> = [];
  for (const member of activeMembers) {
    const pendingOverride = optimisticAlwaysOnByMember.get(member.memberId);
    const resolved = resolveMemberAlwaysOnState({
      activeEnvironmentId: environmentId,
      activeProfileId: status?.profileId ?? null,
      member,
      connectedEnvironmentIds: connectedEnvIds,
      peerStatusByEnvironmentId: peerStatusByEnvironment,
      selfAlwaysOnByMemberId,
      pendingOverride,
    });
    resolvedAlwaysOnByMemberId.set(member.memberId, resolved);
    if (pendingOverride !== undefined && resolved.authoritativeAlwaysOn === pendingOverride.value) {
      convergedAlwaysOnList.push([member.memberId, pendingOverride.token]);
    }
  }
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- clears converged optimistic always-on overrides and their timers in the external store
  useEffect(() => {
    if (convergedAlwaysOnList.length > 0) {
      alwaysOnStore.clearMatching(convergedAlwaysOnList);
    }
  }, [alwaysOnStore, convergedAlwaysOnList]);
  const machinesWithOverrides = activeMembers.filter(
    (member) => (overridesByEnvironment.get(member.environmentId)?.length ?? 0) > 0,
  );
  const syncHealth =
    status !== null ? deriveProfileSyncHealth(status, members, connectedEnvIds) : null;
  const syncBannerState =
    status !== null ? deriveProfileSyncBannerState(status, members, connectedEnvIds) : "none";
  const effectiveRelayEnabled = status?.relay?.enabled === true && status?.relayUsable !== false;
  const trustedMemberIds = new Set<ProfileMemberId>(
    (memberExecTrustQuery.data?.grants ?? []).map((grant) => grant.originMemberId),
  );
  const trustPolicyDeniedReason = memberExecTrustQuery.data?.policyDeniedReason;
  const fleetDrift = computeFleetDriftSummary(memberDigestsQuery.data?.digests ?? []);

  const handleToggleAlwaysOn = async (
    member: ProfileSyncMemberSummary,
    alwaysOn: boolean,
    authoritativeAlwaysOn: boolean,
  ) => {
    if (togglingAlwaysOnMemberIds.has(member.memberId)) return;
    const targetEnvId = member.isSelf ? environmentId : member.environmentId;
    const activeProfileId = status?.profileId ?? null;
    setTogglingAlwaysOnMemberIds((prev) => new Set([...prev, member.memberId]));
    const result = await setAlwaysOnCommand({
      environmentId: targetEnvId,
      input: {
        alwaysOn,
        ...(activeProfileId !== null ? { expectedProfileId: activeProfileId } : {}),
        expectedMemberId: member.memberId,
      },
    });
    setTogglingAlwaysOnMemberIds((prev) => {
      const next = new Set(prev);
      next.delete(member.memberId);
      return next;
    });
    if (result._tag === "Success") {
      if (
        result.value.memberId !== member.memberId ||
        (activeProfileId !== null && result.value.profileId !== activeProfileId)
      ) {
        membersQuery.refresh();
        toastManager.add({
          type: "error",
          title: gt`Could not update always-on hub setting`,
          description: gt`This machine's sync membership changed. Refresh and try again.`,
        });
        return;
      }
      alwaysOnStore.set(member.memberId, result.value.alwaysOn, authoritativeAlwaysOn);
      if (targetEnvId === environmentId) {
        membersQuery.refresh();
      } else if (canReconcile) {
        void reconcileCommand({
          environmentId,
          input: { memberId: member.memberId, force: false },
        }).finally(() => {
          membersQuery.refresh();
        });
      } else {
        membersQuery.refresh();
      }
      toastManager.add({
        type: "success",
        title: result.value.alwaysOn
          ? gt`Marked ${{ machine: member.label }} as always-on hub`
          : gt`Disabled always-on hub for ${{ machine: member.label }}`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not update always-on hub setting`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleToggleMemberExecTrust = async (
    originMemberId: ProfileMemberId,
    label: string,
    enabled: boolean,
  ) => {
    setTogglingTrustMemberIds((prev) => new Set([...prev, originMemberId]));
    const result = await setMemberExecTrustCommand({
      environmentId,
      input: { originMemberId, enabled },
    });
    setTogglingTrustMemberIds((prev) => {
      const next = new Set(prev);
      next.delete(originMemberId);
      return next;
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: enabled
          ? gt`Trusted automatic updates from ${{ machine: label }}`
          : gt`Revoked automatic updates from ${{ machine: label }}`,
      });
      memberExecTrustQuery.refresh();
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not update machine trust`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };
  const allProfileIds = useAtomValue(
    profileSyncEnvironment.environmentProfileIdMapAtom(
      allSyncEnvironments.map((env) => env.environmentId),
    ),
  );
  const otherConnectedEnvs = allSyncEnvironments.filter((env) => {
    if (env.environmentId === environmentId) return false;
    const pid = allProfileIds.has(env.environmentId)
      ? (allProfileIds.get(env.environmentId) ?? null)
      : (env.serverConfig?.profileId ?? null);
    return pid === null;
  });
  const unjoinedOtherEnvs = otherConnectedEnvs.filter(
    (env) => !activeMembers.some((member) => member.environmentId === env.environmentId),
  );
  const managedPolicy = environment.serverConfig?.managedPolicy;
  const syncPolicyDenial =
    status?.policyDeniedReason ?? managedCapabilityDenial(managedPolicy, "profileSync");
  const relayPolicyDenial = managedCapabilityDenial(managedPolicy, "profileSyncRelay");
  const credentialsPolicyDenial = managedCapabilityDenial(managedPolicy, "profileSyncCredentials");

  const handleSyncNow = async () => {
    setReconciling(true);
    const result = await reconcileCommand({ environmentId, input: { force: true } });
    setReconciling(false);
    if (result._tag === "Success") {
      refreshProfileSyncPeerQueries(
        connectedMemberEnvIds.filter((envId) => envId !== environmentId),
      );
      toastManager.add({
        type: "success",
        title: gt`Sync complete`,
        description: gt`Synced with ${{ peers: result.value.syncedPeers }} peer(s), merged ${{ merged: result.value.mergedEntries }} change(s).`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Sync failed`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleCreateProfile = async () => {
    const trimmed = createProfileName.trim();
    if (trimmed.length === 0) return;
    setCreating(true);
    const result = await createCommand({
      environmentId,
      input: {
        profileName: trimmed,
        ...(createAlwaysOn !== undefined ? { alwaysOn: createAlwaysOn } : {}),
        syncCredentials: createSyncCredentials,
      },
    });
    if (result._tag !== "Success") {
      setCreating(false);
      toastManager.add({
        type: "error",
        title: gt`Could not create sync profile`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
      return;
    }

    // Seamlessly add any selected connected machines right away, cleanly adopting the new profile.
    const extraIds = otherConnectedEnvs
      .filter((env) => createExtraMachines.has(env.environmentId))
      .map((env) => env.environmentId);
    let joinedCount = 0;
    const failedJoinLabels: string[] = [];
    for (const joinerId of extraIds) {
      const prepared = await prepareJoinCommand({ environmentId: joinerId, input: {} });
      if (prepared._tag !== "Success") {
        failedJoinLabels.push(
          otherConnectedEnvs.find((env) => env.environmentId === joinerId)?.label ?? joinerId,
        );
        continue;
      }
      const admitted = await admitCommand({
        environmentId,
        input: { candidate: prepared.value },
      });
      if (admitted._tag !== "Success") {
        failedJoinLabels.push(
          otherConnectedEnvs.find((env) => env.environmentId === joinerId)?.label ?? joinerId,
        );
        continue;
      }
      const completed = await completeJoinCommand({
        environmentId: joinerId,
        input: { bundle: admitted.value, keepLocalOverrides: false },
      });
      if (completed._tag === "Success") {
        joinedCount += 1;
      } else {
        failedJoinLabels.push(
          otherConnectedEnvs.find((env) => env.environmentId === joinerId)?.label ?? joinerId,
        );
      }
    }

    setCreating(false);
    statusQuery.refresh();
    membersQuery.refresh();
    if (failedJoinLabels.length > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Sync profile created`,
        description: gt`Could not add ${{ machines: failedJoinLabels.join(", ") }} automatically. Use Add machines to retry.`,
      });
    } else if (joinedCount > 0) {
      toastManager.add({
        type: "success",
        title: gt`Sync profile created`,
        description: gt`Added ${{ count: joinedCount + 1 }} machines to ${{ profile: trimmed }}.`,
      });
    } else {
      toastManager.add({
        type: "success",
        title: gt`Sync profile created`,
      });
    }
  };

  const handleToggleCredentialSync = async (enabled: boolean) => {
    setTogglingCredentials(true);
    const result = await setCredentialSyncCommand({
      environmentId,
      input: { enabled },
    });
    setTogglingCredentials(false);
    if (result._tag === "Success") {
      statusQuery.refresh();
      toastManager.add({
        type: "success",
        title: enabled ? gt`Credential sync enabled` : gt`Credential sync paused`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not update credential sync`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleResetAllOverridesForMachine = async (
    targetEnvId: EnvironmentId,
    machineLabel: string,
  ) => {
    setResettingEnvIds((prev) => new Set([...prev, targetEnvId]));
    const result = await resetAllToSharedCommand({
      environmentId: targetEnvId,
      input: {},
    });
    setResettingEnvIds((prev) => {
      const next = new Set(prev);
      next.delete(targetEnvId);
      return next;
    });
    if (result._tag === "Success") {
      statusQuery.refresh();
      toastManager.add({
        type: "success",
        title: gt`Removed local profile overrides on ${{ machine: machineLabel }}`,
        description: gt`${{ machine: machineLabel }} now follows the shared profile cleanly.`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not remove local overrides`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleResetAllOverridesFleet = async () => {
    for (const member of machinesWithOverrides) {
      await handleResetAllOverridesForMachine(member.environmentId, member.label);
    }
  };

  const handleResetSingleOverride = async (targetEnvId: EnvironmentId, ns: string, key: string) => {
    const result = await resetToSharedCommand({
      environmentId: targetEnvId,
      input: { ns, key },
    });
    if (result._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Could not reset setting`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleLeave = async () => {
    setLeaving(true);
    const result = await leaveCommand({
      environmentId,
      input: { flattenToLocal: true },
    });
    setLeaving(false);
    setLeaveDialogOpen(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Left sync profile`,
        description: gt`Current effective settings were kept locally on ${{ machine: environment.label }}.`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not leave sync profile`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleStartCleanEpoch = async () => {
    setStartingCleanEpoch(true);
    const result = await startCleanEpochCommand({
      environmentId,
      input: status?.profileName ? { profileName: status.profileName } : {},
    });
    setStartingCleanEpoch(false);
    setCleanEpochOpen(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Started clean profile epoch`,
        description: gt`Re-authored ${{ count: result.value.authoredCount }} live entries.`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not start clean profile epoch`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <h2 id="synced-machines" className="text-base font-medium text-foreground">
            <T>Synced machines</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>
              Keep settings, providers, MCP servers, credentials, memory, and instructions in sync
              across your machines.
            </T>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {showEnvironmentPicker ? (
            <Select
              value={environmentId}
              onValueChange={(next) => {
                if (typeof next === "string") onSelectEnvironment(next as EnvironmentId);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Active machine`}>
                <SelectValue>{environment.label}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                {allSyncEnvironments.map((candidate) => (
                  <SelectItem key={candidate.environmentId} value={candidate.environmentId}>
                    {candidate.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {inProfile ? (
            <Button
              size="sm"
              variant="outline"
              disabled={reconciling || !canReconcile}
              onClick={() => void handleSyncNow()}
            >
              {reconciling ? <Spinner size="sm" /> : <RefreshCwIcon className="size-3.5" />}
              <T>Sync now</T>
            </Button>
          ) : null}
        </div>
      </div>

      {syncPolicyDenial ? (
        <Alert variant="warning">
          <AlertTitle>
            <T>Profile Sync disabled by managed policy</T>
          </AlertTitle>
          <AlertDescription>{syncPolicyDenial}</AlertDescription>
        </Alert>
      ) : null}

      <div className="border-b border-border">
        <Tabs value={tab} onValueChange={(next) => onTabChange(next as SyncSettingsTab)}>
          <TabsList>
            <TabsTab value="machines">
              <ServerIcon className="size-3.5" />
              <T>Overview & machines</T>
            </TabsTab>
            <TabsTab value="attention">
              <ShieldCheckIcon className="size-3.5" />
              <T>Needs attention</T>
              {totalAttentionCount > 0 ? (
                <Badge size="sm" variant="warning">
                  <span className="tabular-nums">{totalAttentionCount}</span>
                </Badge>
              ) : null}
            </TabsTab>
            <TabsTab value="relay">
              <CloudIcon className="size-3.5" />
              <T>Relay & backup</T>
            </TabsTab>
            <TabsTab value="repos">
              <FolderGit2Icon className="size-3.5" />
              <T>Repo bindings</T>
            </TabsTab>
          </TabsList>
        </Tabs>
      </div>

      {tab === "machines" ? (
        !inProfile ? (
          <div className="flex flex-col gap-6">
            <SettingsSection
              id="sync-create-profile"
              title={gt`Create a sync profile`}
              description={gt`Start from ${{ machine: environment.label }}'s settings. Other machines you include will adopt this shared profile cleanly.`}
            >
              <SettingsRow
                title={gt`Profile name`}
                description={gt`Shown on every machine that uses this profile.`}
                control={
                  <Input
                    size="sm"
                    value={createProfileName}
                    onChange={(event) => setCreateProfileName(event.target.value)}
                    placeholder={gt`Personal`}
                    aria-label={gt`Profile name`}
                    disabled={!canCreate || syncPolicyDenial !== undefined}
                  />
                }
              />
              <SettingsRow
                title={gt`Sync credentials`}
                description={gt`End-to-end encrypted sync for provider API keys and OAuth tokens, MCP headers/env and OAuth sign-ins, source control tokens, and voice keys.`}
                control={
                  <Switch
                    checked={createSyncCredentials && credentialsPolicyDenial === undefined}
                    disabled={
                      !canCreate ||
                      syncPolicyDenial !== undefined ||
                      credentialsPolicyDenial !== undefined
                    }
                    onCheckedChange={setCreateSyncCredentials}
                    aria-label={gt`Sync credentials`}
                  />
                }
              />
              <SettingsRow
                title={gt`Always-on hub`}
                description={gt`Enable on desktops or servers that stay online so laptops can sync whenever they reconnect.`}
                control={
                  <Switch
                    checked={effectiveCreateAlwaysOn}
                    disabled={!canCreate || syncPolicyDenial !== undefined}
                    onCheckedChange={setCreateAlwaysOn}
                    aria-label={gt`Always-on hub`}
                  />
                }
              />
              {otherConnectedEnvs.length > 0 ? (
                <div className="flex flex-col gap-2 px-4 py-3">
                  <p className="text-xs font-medium text-foreground">
                    <T>Also include these connected machines</T>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Selected machines drop their separate local settings and adopt this shared
                      profile right away.
                    </T>
                  </p>
                  <div className="flex flex-wrap gap-3 pt-1">
                    {otherConnectedEnvs.map((other) => {
                      const checked = createExtraMachines.has(other.environmentId);
                      const checkboxId = `create-include-${other.environmentId}`;
                      return (
                        <label
                          key={other.environmentId}
                          htmlFor={checkboxId}
                          className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                        >
                          <Checkbox
                            id={checkboxId}
                            checked={checked}
                            disabled={creating || syncPolicyDenial !== undefined}
                            onCheckedChange={(next) => {
                              setCreateExtraMachines((prev) => {
                                const copy = new Set(prev);
                                if (next === true) copy.add(other.environmentId);
                                else copy.delete(other.environmentId);
                                return copy;
                              });
                            }}
                          />
                          <span>{other.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
                {allSyncEnvironments.length > 1 ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={syncPolicyDenial !== undefined}
                    onClick={() => setJoinWizardOpen(true)}
                  >
                    <Link2Icon className="size-3.5" />
                    <T>Join existing profile…</T>
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  disabled={
                    creating ||
                    !canCreate ||
                    createProfileName.trim().length === 0 ||
                    syncPolicyDenial !== undefined
                  }
                  onClick={() => void handleCreateProfile()}
                >
                  {creating ? <Spinner size="sm" /> : <PlusIcon className="size-3.5" />}
                  <T>Create sync profile</T>
                </Button>
              </div>
            </SettingsSection>
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            {syncBannerState === "relay_unusable" ? (
              <Alert variant="warning" size="compact" data-slot="sync-relay-unusable-banner">
                <AlertTitle>
                  <T>Relay configured but unusable on this machine</T>
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span>
                      {status.relayUnusableReason === "approval_required" ? (
                        <T>
                          Approve the synced relay configuration in Needs attention before this
                          machine can sync through it.
                        </T>
                      ) : status.relayUnusableReason === "missing_credentials" ? (
                        <T>
                          Add S3 relay credentials on this machine so it can reach your shared
                          relay.
                        </T>
                      ) : status.relayUnusableReason === "policy_denied" ? (
                        <T>Your organization's managed policy blocks relay sync on this machine.</T>
                      ) : (
                        <T>Review your relay configuration so offline machines can stay in sync.</T>
                      )}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {relayPolicyDenial === undefined &&
                      status.relayUnusableReason !== "policy_denied" ? (
                        <Button size="xs" variant="outline" onClick={() => onTabChange("relay")}>
                          <T>Set up relay</T>
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={reconciling || !canReconcile}
                        onClick={() => void handleSyncNow()}
                      >
                        <T>Sync now</T>
                      </Button>
                    </div>
                  </div>
                </AlertDescription>
              </Alert>
            ) : syncBannerState === "disconnected_peers" ? (
              <Alert variant="warning" size="compact" data-slot="sync-disconnected-peers-banner">
                <AlertTitle>
                  <T>Other machines aren't reachable</T>
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span>
                      <T>
                        No other machine is currently connected and no relay is configured. Set up a
                        relay so changes sync even when machines aren't online together.
                      </T>
                    </span>
                    <div className="flex items-center gap-1.5">
                      {relayPolicyDenial === undefined ? (
                        <Button size="xs" variant="outline" onClick={() => onTabChange("relay")}>
                          <T>Set up relay</T>
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={reconciling || !canReconcile}
                        onClick={() => void handleSyncNow()}
                      >
                        <T>Sync now</T>
                      </Button>
                    </div>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}

            {machinesWithOverrides.length > 0 ? (
              <Alert variant="warning" size="compact">
                <AlertTitle>
                  <T>Separate per-machine overrides detected</T>
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span>
                      {gt`${{ machines: machinesWithOverrides.map((m) => m.label).join(", ") }} still have separate local setting overrides. Remove them so every synced machine uses one clean shared profile.`}
                    </span>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canResetAllToShared || resettingEnvIds.size > 0}
                      onClick={() => void handleResetAllOverridesFleet()}
                    >
                      {resettingEnvIds.size > 0 ? (
                        <Spinner size="sm" />
                      ) : (
                        <Trash2Icon className="size-3" />
                      )}
                      <T>Remove all local overrides</T>
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}

            {clientPrefMigration !== null && clientPrefMigration.profileId === status.profileId ? (
              <Alert variant="info" size="compact" data-slot="client-prefs-migration-banner">
                <AlertTitle>
                  <T>Preferences migrated to your Sync Profile</T>
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span>
                      {clientPrefMigration.conflicts.length > 0
                        ? gt`${{ count: clientPrefMigration.conflicts.length }} local preference(s) differed from your shared profile and were kept as per-device overrides.`
                        : gt`Your client preferences now follow this Sync Profile. You can undo this migration within 24 hours.`}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {clientPrefMigration.conflicts.length > 0 ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={migrationBusy}
                          onClick={() => {
                            setMigrationBusy(true);
                            void resetAllClientDeviceOverrides().finally(() =>
                              setMigrationBusy(false),
                            );
                          }}
                        >
                          <T>Follow shared profile</T>
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={migrationBusy}
                        onClick={() => {
                          setMigrationBusy(true);
                          void undoClientPrefMigration().finally(() => setMigrationBusy(false));
                        }}
                      >
                        <RotateCcwIcon className="size-3" />
                        <T>Undo migration</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={migrationBusy}
                        onClick={() => dismissClientPrefMigrationBanner()}
                      >
                        <T>Dismiss</T>
                      </Button>
                    </div>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}

            {status.syncCredentials !== true &&
            status.memberCount > 1 &&
            credentialsPolicyDenial === undefined &&
            canSetCredentialSync &&
            credBannerDismissedProfileId !== status.profileId ? (
              <Alert variant="info" size="compact" data-slot="credential-sync-optin-banner">
                <AlertTitle>
                  <T>Sync provider and MCP credentials automatically</T>
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span>
                      <T>
                        Keep API keys, MCP OAuth tokens, and Antigravity logins synced end-to-end
                        encrypted with single-refresher OAuth protection.
                      </T>
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        disabled={togglingCredentials}
                        onClick={() => void handleToggleCredentialSync(true)}
                      >
                        {togglingCredentials ? (
                          <Spinner size="sm" />
                        ) : (
                          <KeyRoundIcon className="size-3" />
                        )}
                        <T>Enable credential sync</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          if (status.profileId) {
                            setCredBannerDismissedProfileId(status.profileId);
                            try {
                              window.localStorage.setItem(
                                "onicode:sync-cred-optin-dismissed:v1",
                                status.profileId,
                              );
                            } catch {}
                          }
                        }}
                      >
                        <T>Not now</T>
                      </Button>
                    </div>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}

            {recentJoinLabels.length > 0 ? (
              <Alert variant="success" size="compact" data-slot="post-join-bringup-card">
                <AlertTitle>
                  <T>Device bring-up complete</T>
                </AlertTitle>
                <AlertDescription>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <span>
                      {gt`${{ machines: recentJoinLabels.join(", ") }} joined your profile. Shared settings, themes, and trusted resources are syncing automatically; native skills on the new machine stay read-only until imported in Skills settings.`}
                    </span>
                    <Button size="xs" variant="ghost" onClick={() => setRecentJoinLabels([])}>
                      <T>Dismiss</T>
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}

            <SettingsSection
              id="sync-profile-status"
              title={status.profileName ?? gt`Sync profile`}
              description={
                status.lastReconciledAt
                  ? gt`Last synced ${{ time: formatRelativeTimeLabel(status.lastReconciledAt) }}.`
                  : gt`Ready to sync across your machines.`
              }
              headerAction={
                <div className="flex items-center gap-1.5">
                  {unjoinedOtherEnvs.length > 0 ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={syncPolicyDenial !== undefined}
                      onClick={() => setJoinWizardOpen(true)}
                    >
                      <PlusIcon className="size-3" />
                      <T>Add machine…</T>
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canLeave}
                    onClick={() => setLeaveDialogOpen(true)}
                  >
                    <T>Leave profile…</T>
                  </Button>
                </div>
              }
            >
              <SettingsRow
                title={gt`Sync status`}
                description={
                  syncHealth && syncHealth.totalPeerCount === 0
                    ? gt`Only this machine is in the profile so far.`
                    : syncHealth?.allPeersReachable
                      ? gt`All machines in this profile are reachable and sharing one unified configuration.`
                      : gt`Offline machines will catch up automatically when they reconnect or via your relay.`
                }
                control={
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      size="sm"
                      variant={syncHealth?.allPeersReachable ? "success" : "secondary"}
                    >
                      <span className="tabular-nums">
                        {syncHealth && syncHealth.totalPeerCount > 0
                          ? syncHealth.allPeersReachable
                            ? gt`Synced · ${{ count: syncHealth.activeMemberCount }} machines`
                            : gt`${{ reachable: syncHealth.reachablePeerCount + 1 }}/${{ total: syncHealth.activeMemberCount }} machines reachable`
                          : gt`1 machine`}
                      </span>
                    </Badge>
                    {status.clockState !== "ok" ? (
                      <ClockBadge clockState={status.clockState} />
                    ) : null}
                  </div>
                }
              />
              {status.coverage !== undefined ? (
                <SettingsRow
                  title={gt`Sync coverage`}
                  description={
                    <span className="flex flex-wrap items-center gap-1.5 tabular-nums">
                      <span>
                        {gt`${{ bound: status.coverage.repos.bound }} of ${{ totalRepos: status.coverage.repos.bound + status.coverage.repos.unbound }} repositories linked · ${{ syncedSettings: status.coverage.settings.synced }} of ${{ totalSettings: status.coverage.settings.synced + status.coverage.settings.local + status.coverage.settings.held }} settings synced · ${{ synced: status.coverage.notes.synced }} of ${{ totalNotes: status.coverage.notes.synced + status.coverage.notes.local + status.coverage.notes.held }} notes synced · ${{ syncedInstructions: status.coverage.instructions.synced }} of ${{ totalInstructions: status.coverage.instructions.synced + status.coverage.instructions.local + status.coverage.instructions.held }} instructions synced`}
                      </span>
                      {status.coverage.settings.held > 0 ? (
                        <Badge size="sm" variant="warning">
                          {gt`${{ count: status.coverage.settings.held }} settings held`}
                        </Badge>
                      ) : null}
                      {status.coverage.repos.remoteChanged > 0 ? (
                        <Badge size="sm" variant="warning">
                          {gt`${{ count: status.coverage.repos.remoteChanged }} remote changed`}
                        </Badge>
                      ) : null}
                      {status.coverage.notes.held > 0 ? (
                        <Badge size="sm" variant="secondary">
                          {gt`${{ count: status.coverage.notes.held }} notes held`}
                        </Badge>
                      ) : null}
                      {status.coverage.instructions.held > 0 ? (
                        <Badge size="sm" variant="secondary">
                          {gt`${{ count: status.coverage.instructions.held }} instructions held`}
                        </Badge>
                      ) : null}
                    </span>
                  }
                  control={
                    <Button size="xs" variant="outline" onClick={() => onTabChange("repos")}>
                      <T>Review and link</T>
                    </Button>
                  }
                />
              ) : null}
              <SettingsRow
                title={
                  <span className="flex flex-wrap items-center gap-1.5">
                    <KeyRoundIcon aria-hidden className="size-3.5 text-muted-foreground" />
                    <span>
                      <T>Sync credentials</T>
                    </span>
                    {status.syncCredentials === true && (status.syncedCredentialCount ?? 0) > 0 ? (
                      <Badge size="sm" variant="secondary">
                        <span className="tabular-nums">
                          {gt`${{ count: status.syncedCredentialCount ?? 0 }} encrypted`}
                        </span>
                      </Badge>
                    ) : null}
                  </span>
                }
                description={
                  credentialsPolicyDenial ??
                  gt`End-to-end encrypted with each machine's key. Syncs provider API keys and OAuth tokens, MCP headers/env and OAuth sign-ins, source control tokens, and voice keys. Claude CLI logins stay in each machine's OS keychain.`
                }
                control={
                  <Switch
                    checked={status.syncCredentials === true}
                    disabled={
                      togglingCredentials ||
                      !canSetCredentialSync ||
                      syncPolicyDenial !== undefined ||
                      credentialsPolicyDenial !== undefined
                    }
                    onCheckedChange={(checked) => void handleToggleCredentialSync(checked)}
                    aria-label={gt`Sync credentials`}
                  />
                }
              />
            </SettingsSection>

            <SettingsSection
              id="sync-member-roster"
              title={gt`Machines in this profile`}
              description={gt`Joined machines share one profile by default. Remove any leftover local overrides to keep every machine identical.`}
            >
              {activeMembers.length === 0 ? (
                <SettingsRow
                  title={<T>Loading machines…</T>}
                  description={<T>Reading synced machines from this profile.</T>}
                />
              ) : (
                activeMembers.map((member) => {
                  const resolvedAlwaysOn =
                    resolvedAlwaysOnByMemberId.get(member.memberId) ??
                    resolveMemberAlwaysOnState({
                      activeEnvironmentId: environmentId,
                      activeProfileId: status.profileId,
                      member,
                      connectedEnvironmentIds: connectedEnvIds,
                      peerStatusByEnvironmentId: peerStatusByEnvironment,
                      selfAlwaysOnByMemberId,
                      pendingOverride: optimisticAlwaysOnByMember.get(member.memberId),
                    });
                  const targetEnv = envById.get(resolvedAlwaysOn.targetEnvironmentId);
                  const targetSyncPolicyDenial = member.isSelf
                    ? syncPolicyDenial
                    : (peerStatusByEnvironment.get(resolvedAlwaysOn.targetEnvironmentId)
                        ?.policyDeniedReason ??
                      managedCapabilityDenial(
                        targetEnv?.serverConfig?.managedPolicy,
                        "profileSync",
                      ));
                  return (
                    <MemberRosterRow
                      key={member.memberId}
                      member={member}
                      alwaysOn={resolvedAlwaysOn.effectiveAlwaysOn}
                      targetEnvironmentId={resolvedAlwaysOn.targetEnvironmentId}
                      relayEnabled={effectiveRelayEnabled}
                      connectedToApp={resolvedAlwaysOn.targetConnected}
                      memberIdentityMismatch={resolvedAlwaysOn.memberIdentityMismatch}
                      alwaysOnBusy={togglingAlwaysOnMemberIds.has(member.memberId)}
                      alwaysOnPolicyDeniedReason={targetSyncPolicyDenial}
                      onToggleAlwaysOn={(enabled) =>
                        void handleToggleAlwaysOn(
                          member,
                          enabled,
                          resolvedAlwaysOn.authoritativeAlwaysOn,
                        )
                      }
                      overrides={overridesByEnvironment.get(member.environmentId) ?? []}
                      resettingOverrides={resettingEnvIds.has(member.environmentId)}
                      onResetAllOverrides={() =>
                        void handleResetAllOverridesForMachine(member.environmentId, member.label)
                      }
                      onResetSingleOverride={(ns, key) =>
                        void handleResetSingleOverride(member.environmentId, ns, key)
                      }
                      canRemove={canRemoveMember && !member.isSelf && member.status !== "removed"}
                      onRemove={() => setRemovingMember(member)}
                      execTrusted={trustedMemberIds.has(member.memberId)}
                      execTrustDisabled={
                        !(trustedMemberIds.has(member.memberId)
                          ? canRevokeMemberExecTrust
                          : canGrantMemberExecTrust) ||
                        trustPolicyDeniedReason !== undefined ||
                        togglingTrustMemberIds.has(member.memberId)
                      }
                      execTrustDisabledReason={trustPolicyDeniedReason}
                      onToggleExecTrust={(enabled) =>
                        void handleToggleMemberExecTrust(member.memberId, member.label, enabled)
                      }
                    />
                  );
                })
              )}
              {removedMembers.length > 0 ? (
                <div className="border-t border-border px-4 py-2.5">
                  <button
                    type="button"
                    className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => setShowRemovedMembers((current) => !current)}
                  >
                    {showRemovedMembers ? (
                      <ChevronDownIcon className="size-3.5" />
                    ) : (
                      <ChevronRightIcon className="size-3.5" />
                    )}
                    <span className="tabular-nums">
                      {gt`Removed machines (${{ count: removedMembers.length }})`}
                    </span>
                  </button>
                  {showRemovedMembers ? (
                    <div className="mt-2 divide-y divide-border rounded-md border border-border">
                      {removedMembers.map((member) => (
                        <MemberRosterRow
                          key={member.memberId}
                          member={member}
                          alwaysOn={member.alwaysOn}
                          targetEnvironmentId={member.environmentId}
                          relayEnabled={effectiveRelayEnabled}
                          connectedToApp={false}
                          memberIdentityMismatch={false}
                          alwaysOnBusy={false}
                          onToggleAlwaysOn={() => undefined}
                          overrides={[]}
                          resettingOverrides={false}
                          onResetAllOverrides={() => undefined}
                          onResetSingleOverride={() => undefined}
                          canRemove={false}
                          onRemove={() => undefined}
                          execTrusted={false}
                          execTrustDisabled
                          onToggleExecTrust={() => undefined}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </SettingsSection>

            {fleetDrift.memberCount > 0 ? (
              <SettingsSection
                id="sync-fleet-drift"
                title={gt`Fleet alignment & readiness`}
                description={
                  fleetDrift.isFullyAligned
                    ? gt`Every machine in this profile matches the shared configuration and enabled providers are ready.`
                    : gt`Inspect setting differences, per-machine overrides, and provider readiness across your synced machines.`
                }
                headerAction={
                  <Badge size="sm" variant={fleetDrift.isFullyAligned ? "success" : "warning"}>
                    {fleetDrift.isFullyAligned ? (
                      <T>All aligned</T>
                    ) : (
                      gt`${{ count: fleetDrift.divergedKeys.length + fleetDrift.membersWithOverrides.length + fleetDrift.providerReadiness.filter((row) => row.hasMismatch).length }} differences`
                    )}
                  </Badge>
                }
              >
                {fleetDrift.divergedKeys.length > 0 ? (
                  <SettingsRow
                    title={gt`Diverged settings`}
                    description={
                      <span className="flex flex-wrap gap-1.5 pt-0.5">
                        {fleetDrift.divergedKeys.slice(0, 8).map((item) => (
                          <Badge key={item.key} size="sm" variant="secondary">
                            {item.label}
                          </Badge>
                        ))}
                      </span>
                    }
                    control={
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={reconciling || !canReconcile}
                        onClick={() => void handleSyncNow()}
                      >
                        <RefreshCwIcon className="size-3" />
                        <T>Reconcile fleet</T>
                      </Button>
                    }
                  />
                ) : null}
                {fleetDrift.providerReadiness.length > 0 ? (
                  <SettingsRow
                    title={gt`Provider readiness`}
                    description={gt`Desired enabled state syncs automatically; availability reflects each machine's local binary and sign-in status.`}
                  >
                    <div className="mt-2 mb-3 flex flex-col gap-1.5">
                      {fleetDrift.providerReadiness.map((provider) => (
                        <div
                          key={provider.instanceId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/15 px-3 py-2 text-xs"
                        >
                          <span className="font-mono font-medium text-foreground">
                            {provider.instanceId}
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {provider.members.map((m) => (
                              <Badge
                                key={`${provider.instanceId}:${m.memberId}`}
                                size="sm"
                                variant={
                                  m.availability === "ready"
                                    ? "success"
                                    : m.availability === "disabled"
                                      ? "secondary"
                                      : "warning"
                                }
                              >
                                {gt`${{ machine: m.label }}: ${{ state: m.availability.replaceAll("_", " ") }}`}
                              </Badge>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </SettingsRow>
                ) : null}
              </SettingsSection>
            ) : null}

            <div className="flex flex-col gap-3">
              <button
                type="button"
                className="flex w-fit items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                onClick={() => setShowAdvanced((current) => !current)}
              >
                {showAdvanced ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                )}
                <T>Advanced</T>
              </button>
              {showAdvanced ? (
                <SettingsSection
                  id="sync-clean-epoch"
                  title={gt`Advanced & maintenance`}
                  description={gt`Internal ledger metadata and clean epoch reset.`}
                >
                  <SettingsRow
                    title={gt`Profile ID`}
                    description={gt`Cryptographic identifier for this sync profile.`}
                    control={
                      <code className="font-mono text-xs text-muted-foreground">
                        {status.profileId ?? ""}
                      </code>
                    }
                  />
                  <SettingsRow
                    title={gt`Ledger footprint`}
                    description={gt`Tombstones keep deletions consistent; blobs hold synced skills, plugins, workflows, and theme backgrounds.`}
                    control={
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {gt`${{ tombstones: status.tombstoneCount }} tombstones · ${{ bytes: formatBytes(status.blobBytes, locale, messages) }}`}
                      </span>
                    }
                  />
                  <SettingsRow
                    title={gt`Start clean profile epoch`}
                    description={gt`Creates a new profile ID from current live settings and clears old tombstone history.`}
                    control={
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canStartCleanEpoch}
                        onClick={() => setCleanEpochOpen(true)}
                      >
                        <RotateCcwIcon className="size-3.5" />
                        <T>Start clean epoch…</T>
                      </Button>
                    }
                  />
                </SettingsSection>
              ) : null}
            </div>
          </div>
        )
      ) : null}

      {tab === "attention" ? (
        <div id="sync-needs-attention">
          <NeedsAttentionPanel />
        </div>
      ) : null}

      {tab === "relay" ? (
        <RelayAndBackupTab
          key={environmentId}
          environmentId={environmentId}
          profileName={status?.profileName ?? "onicode-profile"}
          inProfile={inProfile}
          relayStatus={status?.relay ?? null}
          hasRelayS3Credentials={status?.hasRelayS3Credentials === true}
          syncPolicyDenial={syncPolicyDenial}
          relayPolicyDenial={relayPolicyDenial}
          canConfigureRelay={canConfigureRelay}
          canExportBackup={canExportBackup}
          canImportBackup={canImportBackup}
        />
      ) : null}

      {tab === "repos" ? (
        <RepoBindingsTab
          environmentId={environmentId}
          bindings={repoBindingsQuery.data?.bindings ?? []}
          attentionItems={attentionQuery.data?.items ?? []}
          onRefresh={() => {
            repoBindingsQuery.refresh();
            attentionQuery.refresh();
          }}
        />
      ) : null}

      {joinWizardOpen ? (
        <JoinProfileWizardDialog
          environments={allSyncEnvironments}
          onClose={() => {
            setJoinWizardOpen(false);
            statusQuery.refresh();
            membersQuery.refresh();
            memberDigestsQuery.refresh();
            memberExecTrustQuery.refresh();
          }}
          onJoined={(labels) => setRecentJoinLabels(labels)}
        />
      ) : null}

      {removingMember !== null ? (
        <RemoveMemberDialog
          environmentId={environmentId}
          target={removingMember}
          allMembers={members}
          onClose={() => {
            setRemovingMember(null);
            statusQuery.refresh();
            membersQuery.refresh();
          }}
        />
      ) : null}

      <AlertDialog open={leaveDialogOpen} onOpenChange={setLeaveDialogOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Leave sync profile on <Var>{environment.label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Your current effective settings, instructions, and memory remain on this machine as
                a standalone setup. This machine will stop syncing future edits with other machines.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={leaving} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={leaving} onClick={() => void handleLeave()}>
              {leaving ? <Spinner size="sm" /> : null}
              <T>Leave profile</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      <AlertDialog open={cleanEpochOpen} onOpenChange={setCleanEpochOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Start a clean profile epoch?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Creates a brand-new profile ID from this machine's current live winners and clears
                accumulated tombstones. Other machines will need to re-join the new epoch.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={startingCleanEpoch} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={startingCleanEpoch}
              onClick={() => void handleStartCleanEpoch()}
            >
              {startingCleanEpoch ? <Spinner size="sm" /> : null}
              <T>Start clean epoch</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

function ClockBadge({ clockState }: { readonly clockState: ProfileSyncStatus["clockState"] }) {
  if (clockState === "ok") {
    return (
      <Badge size="sm" variant="success">
        <T>Clock OK</T>
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="warning">
      {clockState === "ahead" ? <T>Clock ahead</T> : <T>Clock behind</T>}
    </Badge>
  );
}

function transportBadgeLabel(kind: MemberTransportKind, gt: ReturnType<typeof useGT>): string {
  switch (kind) {
    case "direct":
      return gt`Direct`;
    case "ssh":
      return gt`SSH`;
    case "pipe":
      return gt`Via desktop app`;
    case "relay":
      return gt`Via relay`;
    case "offline":
      return gt`Offline`;
  }
}

function MemberRosterRow({
  member,
  alwaysOn,
  targetEnvironmentId,
  relayEnabled,
  connectedToApp,
  memberIdentityMismatch,
  alwaysOnBusy,
  alwaysOnPolicyDeniedReason,
  onToggleAlwaysOn,
  overrides,
  resettingOverrides,
  onResetAllOverrides,
  onResetSingleOverride,
  canRemove,
  onRemove,
  execTrusted,
  execTrustDisabled,
  execTrustDisabledReason,
  onToggleExecTrust,
}: {
  readonly member: ProfileSyncMemberSummary;
  readonly alwaysOn: boolean;
  readonly targetEnvironmentId: EnvironmentId;
  readonly relayEnabled: boolean;
  readonly connectedToApp: boolean;
  readonly memberIdentityMismatch: boolean;
  readonly alwaysOnBusy: boolean;
  readonly alwaysOnPolicyDeniedReason?: string | undefined;
  readonly onToggleAlwaysOn: (enabled: boolean) => void;
  readonly overrides: ReadonlyArray<{
    readonly ns: string;
    readonly key: string;
    readonly setAt: string;
  }>;
  readonly resettingOverrides: boolean;
  readonly onResetAllOverrides: () => void;
  readonly onResetSingleOverride: (ns: string, key: string) => void;
  readonly canRemove: boolean;
  readonly onRemove: () => void;
  readonly execTrusted: boolean;
  readonly execTrustDisabled: boolean;
  readonly execTrustDisabledReason?: string | undefined;
  readonly onToggleExecTrust: (enabled: boolean) => void;
}) {
  const gt = useGT();
  const [expandedOverrides, setExpandedOverrides] = useState(false);
  const canResetForMember = useAtomValue(
    profileSyncEnvironment.resetAllToShared.permissionAtom(
      connectedToApp ? targetEnvironmentId : null,
    ),
  );
  const canSetAlwaysOnForMember = useAtomValue(
    profileSyncEnvironment.setAlwaysOn.permissionAtom(connectedToApp ? targetEnvironmentId : null),
  );
  const canResetOverrides = connectedToApp && canResetForMember;
  const alwaysOnDisabledReason =
    alwaysOnPolicyDeniedReason ??
    (memberIdentityMismatch
      ? gt`This machine's sync membership changed. Refresh and try again.`
      : !connectedToApp
        ? gt`Connect to ${{ machine: member.label }} in this app or change Always-on hub from that machine's settings.`
        : !canSetAlwaysOnForMember
          ? gt`Your session on ${{ machine: member.label }} does not have permission to update settings.`
          : undefined);
  const alwaysOnDisabled =
    !connectedToApp ||
    !canSetAlwaysOnForMember ||
    alwaysOnPolicyDeniedReason !== undefined ||
    alwaysOnBusy;
  const rawTransport = inferMemberTransport(member, relayEnabled);
  const transport: MemberTransportKind =
    !member.isSelf && member.status === "active" && rawTransport === "offline" && connectedToApp
      ? "pipe"
      : rawTransport;
  const statusVariant =
    member.status === "active"
      ? "success"
      : member.status === "disputed"
        ? "warning"
        : member.status === "removed"
          ? "error"
          : "secondary";

  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-1.5">
          <span>{member.label}</span>
          {member.isSelf ? (
            <Badge size="sm" variant="outline">
              <T>This machine</T>
            </Badge>
          ) : null}
          {alwaysOn ? (
            <Badge size="sm" variant="info">
              <T>Always-on</T>
            </Badge>
          ) : null}
          <Badge size="sm" variant={statusVariant}>
            {member.status === "active" ? (
              <T>Active</T>
            ) : member.status === "disputed" ? (
              <T>Disputed</T>
            ) : member.status === "removed" ? (
              <T>Removed</T>
            ) : (
              <T>Unendorsed</T>
            )}
          </Badge>
          {overrides.length > 0 ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-2xs font-medium text-warning-foreground hover:bg-warning/15"
              onClick={() => setExpandedOverrides((current) => !current)}
            >
              <span className="tabular-nums">
                {gt`${{ count: overrides.length }} local overrides`}
              </span>
              {expandedOverrides ? (
                <ChevronDownIcon className="size-3" />
              ) : (
                <ChevronRightIcon className="size-3" />
              )}
            </button>
          ) : null}
        </span>
      }
      description={
        <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {member.status === "active" ? (
            <>
              {overrides.length === 0 ? (
                <>
                  <span>
                    <T>Using shared profile</T>
                  </span>
                  <span aria-hidden>·</span>
                </>
              ) : null}
              <span>{transportBadgeLabel(transport, gt)}</span>
              <span aria-hidden>·</span>
              <span>
                {member.isSelf
                  ? gt`Current host`
                  : member.lastSyncedAt
                    ? gt`Last synced ${{ time: formatRelativeTimeLabel(member.lastSyncedAt) }}`
                    : connectedToApp
                      ? gt`Connected`
                      : gt`Waiting to sync`}
              </span>
            </>
          ) : (
            <span>{transportBadgeLabel(transport, gt)}</span>
          )}
        </span>
      }
      control={
        <div className="flex flex-wrap items-center gap-3">
          {member.status === "active" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Switch
                      aria-label={gt`Always-on hub for ${{ machine: member.label }}`}
                      checked={alwaysOn}
                      disabled={alwaysOnDisabled}
                      onCheckedChange={(checked) => onToggleAlwaysOn(checked)}
                    />
                    <span>
                      <T>Always-on hub</T>
                    </span>
                  </label>
                }
              />
              <TooltipPopup>
                {alwaysOnDisabledReason ??
                  gt`Keep enabled on desktops or servers that stay online so this machine can act as a hub, send relay heartbeats, and handle background OAuth refreshes.`}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {!member.isSelf && member.status === "active" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Switch
                      aria-label={gt`Auto-apply trusted changes from ${{ machine: member.label }}`}
                      checked={execTrusted}
                      disabled={execTrustDisabled}
                      onCheckedChange={(checked) => onToggleExecTrust(checked)}
                    />
                    <span>
                      <T>Auto-apply</T>
                    </span>
                  </label>
                }
              />
              <TooltipPopup>
                {execTrustDisabledReason ??
                  gt`Automatically apply executable changes (skills, plugins, MCP servers, workflows) authored by this machine.`}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {overrides.length > 0 && canResetOverrides ? (
            <Button
              size="xs"
              variant="outline"
              disabled={resettingOverrides}
              onClick={onResetAllOverrides}
            >
              {resettingOverrides ? <Spinner size="sm" /> : <Trash2Icon className="size-3" />}
              <T>Remove local overrides</T>
            </Button>
          ) : null}
          {canRemove ? (
            <Button size="xs" variant="ghost" onClick={onRemove}>
              <UserRoundXIcon className="size-3.5" />
              <T>Remove & revoke…</T>
            </Button>
          ) : null}
        </div>
      }
    >
      {expandedOverrides && overrides.length > 0 ? (
        <div className="mt-2 mb-3 flex flex-col gap-1.5 rounded-md border border-border bg-muted/20 p-2.5">
          <p className="text-2xs font-medium text-muted-foreground">
            <T>Machine-specific setting overrides</T>
          </p>
          <ul className="divide-y divide-border/60">
            {overrides.map((item) => (
              <li
                key={`${item.ns}/${item.key}`}
                className="flex items-center justify-between gap-2 py-1.5 text-xs"
              >
                <span className="min-w-0 truncate text-foreground">
                  {humanizeMachineOverrideKey(item.ns, item.key)}
                </span>
                {canResetOverrides ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => onResetSingleOverride(item.ns, item.key)}
                  >
                    <T>Reset to shared</T>
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </SettingsRow>
  );
}

const canPrepareJoinListAtom = environmentAtomList(
  "synced-machines:can-prepare-join",
  (environmentId) => profileSyncEnvironment.prepareJoin.permissionAtom(environmentId),
);

const canCompleteJoinTrustListAtom = environmentAtomList(
  "synced-machines:can-complete-join:trust",
  (environmentId) =>
    profileSyncEnvironment.completeJoin.permissionAtom(environmentId, { trustAdmitter: true }),
);

const canCompleteJoinNoTrustListAtom = environmentAtomList(
  "synced-machines:can-complete-join:no-trust",
  (environmentId) =>
    profileSyncEnvironment.completeJoin.permissionAtom(environmentId, { trustAdmitter: false }),
);

function JoinProfileWizardDialog({
  environments,
  onClose,
  onJoined,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly onClose: () => void;
  readonly onJoined?: (joinedLabels: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const profileIds = useAtomValue(
    profileSyncEnvironment.environmentProfileIdMapAtom(
      environments.map((env) => env.environmentId),
    ),
  );
  const profileIdOf = (env: EnvironmentPresentation) =>
    profileIds.has(env.environmentId)
      ? (profileIds.get(env.environmentId) ?? null)
      : (env.serverConfig?.profileId ?? null);
  const joinedEnvs = environments.filter((env) => profileIdOf(env) !== null);
  const unjoinedEnvs = environments.filter((env) => profileIdOf(env) === null);

  const [selectedAdmitterId, setSelectedAdmitterId] = useState<EnvironmentId | null>(null);
  const [selectedJoinerIds, setSelectedJoinerIds] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(unjoinedEnvs.map((env) => env.environmentId)),
  );
  const admitterId =
    selectedAdmitterId !== null &&
    joinedEnvs.some((env) => env.environmentId === selectedAdmitterId)
      ? selectedAdmitterId
      : (joinedEnvs[0]?.environmentId ?? null);
  const activeJoinerIds = unjoinedEnvs
    .filter((env) => selectedJoinerIds.has(env.environmentId))
    .map((env) => env.environmentId);
  const firstJoinerId = activeJoinerIds[0] ?? null;
  const [alwaysOn, setAlwaysOn] = useState<boolean | undefined>(undefined);
  const detectedJoinAlwaysOn =
    activeJoinerIds.length === 1 &&
    unjoinedEnvs.find((env) => env.environmentId === activeJoinerIds[0])?.serverConfig?.environment
      .alwaysOn === true;
  const effectiveJoinAlwaysOn = alwaysOn ?? detectedJoinAlwaysOn;
  // Default false: drop standalone per-machine profile and cleanly adopt the shared profile.
  const [keepLocalOverrides, setKeepLocalOverrides] = useState(false);
  const [trustAdmitter, setTrustAdmitter] = useState(true);
  const [step, setStep] = useState<"idle" | "prepare" | "admit" | "complete">("idle");
  const [activeJoinLabel, setActiveJoinLabel] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  const prepareJoin = useAtomCommand(profileSyncEnvironment.prepareJoin, { reportFailure: false });
  const admit = useAtomCommand(profileSyncEnvironment.admit, { reportFailure: false });
  const completeJoin = useAtomCommand(profileSyncEnvironment.completeJoin, {
    reportFailure: false,
  });

  const activeJoinerIdsKey = environmentIdsKey(activeJoinerIds);
  const preparePermissions = useAtomValue(canPrepareJoinListAtom(activeJoinerIdsKey));
  const canAdmit = useAtomValue(profileSyncEnvironment.admit.permissionAtom(admitterId));
  const completeTrustPermissions = useAtomValue(canCompleteJoinTrustListAtom(activeJoinerIdsKey));
  const completeNoTrustPermissions = useAtomValue(
    canCompleteJoinNoTrustListAtom(activeJoinerIdsKey),
  );
  const completePermissions = trustAdmitter ? completeTrustPermissions : completeNoTrustPermissions;
  const canPrepare = activeJoinerIds.length > 0 && preparePermissions.every(Boolean);
  const canComplete = activeJoinerIds.length > 0 && completePermissions.every(Boolean);

  const runJoin = async () => {
    if (admitterId === null || activeJoinerIds.length === 0) return;
    setError(null);
    let succeeded = 0;
    const joinedLabels: Array<string> = [];

    for (const joinerId of activeJoinerIds) {
      const label =
        unjoinedEnvs.find((env) => env.environmentId === joinerId)?.label ?? String(joinerId);
      setActiveJoinLabel(label);
      setStep("prepare");
      const prepared = await prepareJoin({ environmentId: joinerId, input: {} });
      if (prepared._tag !== "Success") {
        setStep("idle");
        setError(formatEnvironmentQueryError(prepared.cause, messages));
        if (joinedLabels.length > 0) onJoined?.(joinedLabels);
        return;
      }

      setStep("admit");
      const admitted = await admit({
        environmentId: admitterId,
        input: {
          candidate: prepared.value,
          ...(alwaysOn !== undefined ? { alwaysOn } : {}),
        },
      });
      if (admitted._tag !== "Success") {
        setStep("idle");
        setError(formatEnvironmentQueryError(admitted.cause, messages));
        if (joinedLabels.length > 0) onJoined?.(joinedLabels);
        return;
      }

      setStep("complete");
      const completed = await completeJoin({
        environmentId: joinerId,
        input: {
          bundle: admitted.value,
          ...(alwaysOn !== undefined ? { alwaysOn } : {}),
          keepLocalOverrides,
          trustAdmitter,
        },
      });
      if (completed._tag !== "Success") {
        setStep("idle");
        setError(formatEnvironmentQueryError(completed.cause, messages));
        if (joinedLabels.length > 0) onJoined?.(joinedLabels);
        return;
      }
      succeeded += 1;
      joinedLabels.push(label);
      setSelectedJoinerIds((prev) => {
        const next = new Set(prev);
        next.delete(joinerId);
        return next;
      });
    }

    setStep("idle");
    toastManager.add({
      type: "success",
      title:
        succeeded > 1
          ? gt`${{ count: succeeded }} machines joined sync profile`
          : gt`Machine joined sync profile`,
    });
    if (joinedLabels.length > 0) {
      onJoined?.(joinedLabels);
    }
    onClose();
  };

  const busy = step !== "idle";
  const lacksPermissions =
    admitterId !== null && firstJoinerId !== null && (!canPrepare || !canAdmit || !canComplete);
  const ready =
    admitterId !== null &&
    activeJoinerIds.length > 0 &&
    !activeJoinerIds.includes(admitterId) &&
    canPrepare &&
    canAdmit &&
    canComplete;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Add machines to sync profile</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Selected machines adopt the shared profile and receive your synced settings and
              encrypted credentials automatically.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {joinedEnvs.length === 0 || unjoinedEnvs.length === 0 ? (
              <Alert variant="warning" size="compact">
                <AlertDescription>
                  {joinedEnvs.length === 0 ? (
                    <T>Create a sync profile on one connected machine first.</T>
                  ) : (
                    <T>All connected machines are already in this sync profile.</T>
                  )}
                </AlertDescription>
              </Alert>
            ) : (
              <>
                {joinedEnvs.length > 1 ? (
                  <div className="grid gap-1.5">
                    <Label>
                      <T>Source machine</T>
                    </Label>
                    <Select
                      value={admitterId ?? ""}
                      onValueChange={(next) => {
                        if (typeof next === "string") setSelectedAdmitterId(next as EnvironmentId);
                      }}
                      disabled={busy}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Source machine`}>
                        <SelectValue>
                          {joinedEnvs.find((env) => env.environmentId === admitterId)?.label ?? ""}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="start">
                        {joinedEnvs.map((env) => (
                          <SelectItem key={env.environmentId} value={env.environmentId}>
                            {env.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}

                <div className="grid gap-1.5">
                  <Label>
                    <T>Machines to add</T>
                  </Label>
                  <div className="flex flex-col gap-2 rounded-md border border-border p-2.5">
                    {unjoinedEnvs.map((env) => {
                      const checkboxId = `join-machine-${env.environmentId}`;
                      return (
                        <label
                          key={env.environmentId}
                          htmlFor={checkboxId}
                          className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                        >
                          <Checkbox
                            id={checkboxId}
                            checked={selectedJoinerIds.has(env.environmentId)}
                            disabled={busy}
                            onCheckedChange={(next) => {
                              setSelectedJoinerIds((prev) => {
                                const copy = new Set(prev);
                                if (next === true) copy.add(env.environmentId);
                                else copy.delete(env.environmentId);
                                return copy;
                              });
                            }}
                          />
                          <span>{env.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <label
                  htmlFor="join-always-on"
                  className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                >
                  <Checkbox
                    id="join-always-on"
                    checked={effectiveJoinAlwaysOn}
                    disabled={busy}
                    onCheckedChange={(next) => setAlwaysOn(next === true)}
                  />
                  <span>
                    <T>Mark as always-on hub</T>
                  </span>
                </label>

                <label
                  htmlFor="join-trust-admitter"
                  className="flex cursor-pointer items-start gap-2 text-xs text-foreground"
                >
                  <Checkbox
                    id="join-trust-admitter"
                    checked={trustAdmitter}
                    disabled={busy}
                    onCheckedChange={(next) => setTrustAdmitter(next === true)}
                  />
                  <span>
                    <T>
                      Trust source machine to auto-apply executable changes (skills, plugins, MCP
                      servers, workflows)
                    </T>
                  </span>
                </label>

                <label
                  htmlFor="join-keep-local-overrides"
                  className="flex cursor-pointer items-start gap-2 text-xs text-muted-foreground"
                >
                  <Checkbox
                    id="join-keep-local-overrides"
                    checked={keepLocalOverrides}
                    disabled={busy}
                    onCheckedChange={(next) => setKeepLocalOverrides(next === true)}
                  />
                  <span>
                    <T>
                      Keep differing local settings as per-machine overrides (leave unchecked to
                      replace each machine's separate profile cleanly)
                    </T>
                  </span>
                </label>
              </>
            )}

            {lacksPermissions ? (
              <Alert variant="warning" size="compact">
                <AlertDescription>
                  <T>
                    Your connection needs full access permissions on both machines to add them to
                    this sync profile.
                  </T>
                </AlertDescription>
              </Alert>
            ) : null}

            {busy ? (
              <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner size="sm" />
                {step === "prepare" ? (
                  <T>
                    Preparing <Var>{activeJoinLabel}</Var>…
                  </T>
                ) : step === "admit" ? (
                  <T>
                    Authorizing <Var>{activeJoinLabel}</Var> and encrypting credentials…
                  </T>
                ) : (
                  <T>
                    Applying shared profile on <Var>{activeJoinLabel}</Var>…
                  </T>
                )}
              </p>
            ) : null}

            {error ? (
              <Alert variant="error" size="compact">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={busy || !ready} onClick={() => void runJoin()}>
            {busy ? <Spinner size="sm" /> : null}
            {activeJoinerIds.length > 1 ? (
              <T>
                Add <Var>{activeJoinerIds.length}</Var> machines
              </T>
            ) : (
              <T>Add machine</T>
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RemoveMemberDialog({
  environmentId,
  target,
  allMembers,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: ProfileSyncMemberSummary;
  readonly allMembers: ReadonlyArray<ProfileSyncMemberSummary>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const removeMember = useAtomCommand(profileSyncEnvironment.removeMember, {
    reportFailure: false,
  });
  const admittedChildren = admittedChildrenOf(allMembers, target.memberId);
  // Explicitly unchecked by default so stolen-laptop Sybil children are silently rejected unless kept.
  const [keepAdmitted, setKeepAdmitted] = useState<ReadonlySet<ProfileMemberId>>(() => new Set());
  const [revokeSessions, setRevokeSessions] = useState(true);
  const [rollbackRecentExecEntries, setRollbackRecentExecEntries] = useState(true);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProfileSyncRemoveMemberResult | null>(null);

  const toggleChild = (memberId: ProfileMemberId, checked: boolean) => {
    setKeepAdmitted((prev) => {
      const next = new Set(prev);
      if (checked) next.add(memberId);
      else next.delete(memberId);
      return next;
    });
  };

  const confirmRemove = async () => {
    setBusy(true);
    setError(null);
    const response = await removeMember({
      environmentId,
      input: {
        memberId: target.memberId,
        keepAdmitted: [...keepAdmitted],
        revokeSessions,
        rollbackRecentExecEntries,
        ...(reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      },
    });
    setBusy(false);
    if (response._tag === "Success") {
      setResult(response.value);
    } else {
      setError(formatEnvironmentQueryError(response.cause, messages));
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {result ? (
              <T>
                Removed <Var>{target.label}</Var>
              </T>
            ) : (
              <T>
                Remove and revoke <Var>{target.label}</Var>?
              </T>
            )}
          </DialogTitle>
          <DialogDescription>
            {result ? (
              <T>
                Membership revocation is signed and fleet sessions were revoked. Complete the
                checklist below if this device was lost or stolen.
              </T>
            ) : (
              <T>
                Revokes this machine from the sync profile, re-authors live entries under this
                machine, rotates relay encryption keys, and revokes fleet sessions.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {result ? (
            <div className="flex flex-col gap-3">
              <div className="rounded-md border border-border bg-muted/20 p-3 text-xs text-muted-foreground tabular-nums">
                <p>
                  {gt`Re-authored ${{ reauthored: result.reauthoredCount }} entries · Purged ${{ purged: result.purgedEntries }} entries · Revoked ${{ sessions: result.revokedSessionCount }} session(s)`}
                  {(result.rolledBackExecCount ?? 0) > 0
                    ? gt` · Rolled back ${{ rolledBack: result.rolledBackExecCount ?? 0 }} recent exec change(s)`
                    : ""}
                </p>
              </div>
              {(result.staticTokenRevokeChecklist?.length ?? 0) > 0 ? (
                <Alert variant="warning" size="compact">
                  <AlertTitle>
                    <T>Static tokens & API keys to rotate</T>
                  </AlertTitle>
                  <AlertDescription>
                    <ul className="mt-1 list-disc space-y-1 ps-4">
                      {result.staticTokenRevokeChecklist!.map((item) => (
                        <li key={`${item.kind}:${item.label}:${item.target ?? ""}`}>
                          <span className="font-medium">{item.label}</span>
                          {item.target ? ` (${item.target})` : ""}
                        </li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              ) : null}
              <Alert variant="warning" size="compact">
                <AlertTitle>
                  <T>Post-removal security checklist</T>
                </AlertTitle>
                <AlertDescription>
                  <ul className="mt-1 list-disc space-y-1 ps-4">
                    <li>
                      <T>Rotate your Bitwarden API key (client secret) if configured.</T>
                    </li>
                    <li>
                      <T>Revoke OAuth tokens for Claude, Codex, GitHub, and other providers.</T>
                    </li>
                    <li>
                      <T>
                        Rotate BYO S3 or shared-folder relay credentials to revoke write/delete
                        access on the relay storage.
                      </T>
                    </li>
                  </ul>
                </AlertDescription>
              </Alert>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {admittedChildren.length > 0 ? (
                <div className="flex flex-col gap-2 rounded-md border border-border bg-warning/6 p-3">
                  <p className="text-xs font-medium text-foreground">
                    <T>
                      Machines admitted by <Var>{target.label}</Var>
                    </T>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Only check machines you recognize. Unchecked machines are silently rejected to
                      block unauthorized devices admitted from a stolen laptop.
                    </T>
                  </p>
                  <div className="flex flex-col gap-2 pt-1">
                    {admittedChildren.map((child) => {
                      const checkboxId = `keep-admitted-${child.memberId}`;
                      return (
                        <label
                          key={child.memberId}
                          htmlFor={checkboxId}
                          className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                        >
                          <Checkbox
                            id={checkboxId}
                            checked={keepAdmitted.has(child.memberId)}
                            disabled={busy}
                            onCheckedChange={(next) => toggleChild(child.memberId, next === true)}
                          />
                          <span>{gt`Keep ${{ machine: child.label }}`}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <label
                htmlFor="remove-revoke-sessions"
                className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
              >
                <Checkbox
                  id="remove-revoke-sessions"
                  checked={revokeSessions}
                  disabled={busy}
                  onCheckedChange={(next) => setRevokeSessions(next === true)}
                />
                <span>
                  <T>Also revoke auth sessions and peer links for this machine</T>
                </span>
              </label>

              <label
                htmlFor="remove-rollback-recent-exec"
                className="flex cursor-pointer items-start gap-2 text-xs text-foreground"
              >
                <Checkbox
                  id="remove-rollback-recent-exec"
                  checked={rollbackRecentExecEntries}
                  disabled={busy}
                  onCheckedChange={(next) => setRollbackRecentExecEntries(next === true)}
                />
                <span>
                  <T>Roll back executable changes authored by this machine in the last 24 hours</T>
                </span>
              </label>

              <div className="grid gap-1.5">
                <Label htmlFor="remove-member-reason">
                  <T>Reason (optional)</T>
                </Label>
                <Input
                  id="remove-member-reason"
                  size="sm"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  placeholder={gt`Lost laptop / retired hardware`}
                  disabled={busy}
                />
              </div>

              {error ? (
                <Alert variant="error" size="compact">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
            </div>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {result ? (
            <Button onClick={onClose}>
              <T>Done</T>
            </Button>
          ) : (
            <>
              <Button variant="outline" disabled={busy} onClick={onClose}>
                <T>Cancel</T>
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => void confirmRemove()}>
                {busy ? <Spinner size="sm" /> : null}
                <T>Remove & revoke</T>
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RelayAndBackupTab({
  environmentId,
  profileName,
  inProfile,
  relayStatus,
  hasRelayS3Credentials,
  syncPolicyDenial,
  relayPolicyDenial,
  canConfigureRelay,
  canExportBackup,
  canImportBackup,
}: {
  readonly environmentId: EnvironmentId;
  readonly profileName: string;
  readonly inProfile: boolean;
  readonly relayStatus: ProfileSyncStatus["relay"];
  readonly hasRelayS3Credentials: boolean;
  readonly syncPolicyDenial: string | undefined;
  readonly relayPolicyDenial: string | undefined;
  readonly canConfigureRelay: boolean;
  readonly canExportBackup: boolean;
  readonly canImportBackup: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const configureRelay = useAtomCommand(profileSyncEnvironment.configureRelay, {
    reportFailure: false,
  });
  const exportBackup = useAtomCommand(profileSyncEnvironment.exportBackup, {
    reportFailure: false,
  });
  const importBackup = useAtomCommand(profileSyncEnvironment.importBackup, {
    reportFailure: false,
  });

  const [relayKindDraft, setRelayKindDraft] = useState<"none" | "folder" | "s3" | null>(null);
  const [folderPathDraft, setFolderPathDraft] = useState<string | null>(null);
  const [s3EndpointDraft, setS3EndpointDraft] = useState<string | null>(null);
  const [s3BucketDraft, setS3BucketDraft] = useState<string | null>(null);
  const [s3RegionDraft, setS3RegionDraft] = useState<string | null>(null);
  const [s3PrefixDraft, setS3PrefixDraft] = useState<string | null>(null);
  const [s3ForcePathStyleDraft, setS3ForcePathStyleDraft] = useState<boolean | null>(null);
  const [s3AccessKeyId, setS3AccessKeyId] = useState("");
  const [s3SecretAccessKey, setS3SecretAccessKey] = useState("");
  const [s3SessionToken, setS3SessionToken] = useState("");
  const [savingRelay, setSavingRelay] = useState(false);

  const relayConfigured = relayStatus?.enabled === true;
  const relayKind: "none" | "folder" | "s3" =
    relayKindDraft ?? (relayStatus?.enabled ? relayStatus.kind : "none");
  const folderPath = folderPathDraft ?? relayStatus?.localPath ?? "";
  const s3Endpoint = s3EndpointDraft ?? relayStatus?.endpoint ?? "";
  const s3Bucket = s3BucketDraft ?? relayStatus?.bucket ?? "";
  const s3Region = s3RegionDraft ?? relayStatus?.region ?? "auto";
  const s3Prefix = s3PrefixDraft ?? relayStatus?.prefix ?? "";
  const s3ForcePathStyle = s3ForcePathStyleDraft ?? relayStatus?.forcePathStyle ?? false;

  const [exportPassphrase, setExportPassphrase] = useState("");
  const [exportConfirm, setExportConfirm] = useState("");
  const [exporting, setExporting] = useState(false);
  const [lastExportStats, setLastExportStats] = useState<{
    readonly entryCount: number;
    readonly blobCount: number;
  } | null>(null);

  const [importPassphrase, setImportPassphrase] = useState("");
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const pickRelayFolder = async () => {
    const api = readLocalApi();
    if (!api) return;
    const picked = await api.dialogs.pickFolder({ targetEnvironmentId: environmentId });
    if (picked) setFolderPathDraft(picked);
  };

  const handleSaveRelay = async () => {
    setSavingRelay(true);
    let config: ProfileRelayConfig | null = null;
    let credentials:
      | {
          readonly accessKeyId: string;
          readonly secretAccessKey: string;
          readonly sessionToken?: string;
        }
      | undefined;

    if (relayKind === "folder") {
      config = {
        kind: "folder",
        enabled: true,
        ...(folderPath.trim().length > 0 ? { localPath: folderPath.trim() } : {}),
      };
    } else if (relayKind === "s3") {
      config = {
        kind: "s3",
        enabled: true,
        endpoint: s3Endpoint.trim(),
        bucket: s3Bucket.trim(),
        region: s3Region.trim() || "auto",
        prefix: s3Prefix.trim(),
        forcePathStyle: s3ForcePathStyle,
      };
      if (s3AccessKeyId.trim().length > 0 && s3SecretAccessKey.trim().length > 0) {
        credentials = {
          accessKeyId: s3AccessKeyId.trim(),
          secretAccessKey: s3SecretAccessKey.trim(),
          ...(s3SessionToken.trim().length > 0 ? { sessionToken: s3SessionToken.trim() } : {}),
        };
      }
    }

    const result = await configureRelay({
      environmentId,
      input: {
        config,
        ...(credentials !== undefined ? { credentials } : {}),
      },
    });
    setSavingRelay(false);
    if (result._tag === "Success") {
      setRelayKindDraft(null);
      setFolderPathDraft(null);
      setS3EndpointDraft(null);
      setS3BucketDraft(null);
      setS3RegionDraft(null);
      setS3PrefixDraft(null);
      setS3ForcePathStyleDraft(null);
      setS3SecretAccessKey("");
      setS3SessionToken("");
      toastManager.add({
        type: "success",
        title: config === null ? gt`Relay disabled` : gt`Relay settings saved`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not save relay settings`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleExport = async () => {
    if (exportPassphrase.length < 8 || exportPassphrase !== exportConfirm) return;
    setExporting(true);
    const result = await exportBackup({
      environmentId,
      input: { passphrase: exportPassphrase },
    });
    setExporting(false);
    if (result._tag === "Success") {
      downloadEncryptedProfileBackup(result.value.bytesBase64, profileName);
      setLastExportStats({
        entryCount: result.value.entryCount,
        blobCount: result.value.blobCount,
      });
      setExportPassphrase("");
      setExportConfirm("");
      toastManager.add({
        type: "success",
        title: gt`Encrypted backup downloaded`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not export backup`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleImport = async () => {
    if (importFile === null || importPassphrase.trim().length === 0) return;
    setImporting(true);
    const bytesBase64 = await readFileAsBase64(importFile);
    const result = await importBackup({
      environmentId,
      input: { bytesBase64, passphrase: importPassphrase },
    });
    setImporting(false);
    if (result._tag === "Success") {
      setImportFile(null);
      setImportPassphrase("");
      toastManager.add({
        type: "success",
        title: gt`Backup imported into new profile epoch`,
        description: gt`Imported ${{ entries: result.value.importedEntryCount }} entries and ${{ blobs: result.value.importedBlobCount }} blobs. Executable items await approval.`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not import backup`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const relayReadOnly =
    !inProfile ||
    !canConfigureRelay ||
    syncPolicyDenial !== undefined ||
    relayPolicyDenial !== undefined;
  const importDisabled = !canImportBackup || importing || syncPolicyDenial !== undefined;
  const s3HasAccessKey = s3AccessKeyId.trim().length > 0;
  const s3HasSecretKey = s3SecretAccessKey.trim().length > 0;
  const s3CredentialsValid = hasRelayS3Credentials
    ? s3HasAccessKey === s3HasSecretKey
    : s3HasAccessKey && s3HasSecretKey;
  const canSubmitRelay =
    !relayReadOnly &&
    !savingRelay &&
    ((relayKind === "none" && relayConfigured) ||
      (relayKind === "folder" && folderPath.trim().length > 0) ||
      (relayKind === "s3" &&
        s3Endpoint.trim().length > 0 &&
        s3Bucket.trim().length > 0 &&
        s3CredentialsValid));

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        id="sync-relay"
        title={gt`BYO encrypted relay`}
        description={gt`Sync laptops that are never online at the same time through your own synced folder (iCloud Drive, Syncthing, Dropbox) or S3-compatible bucket. End-to-end encrypted before upload.`}
      >
        {relayPolicyDenial ? (
          <div className="px-4 pt-3">
            <Alert variant="warning" size="compact">
              <AlertDescription>{relayPolicyDenial}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        {relayStatus?.warning ? (
          <div className="px-4 pt-3">
            <Alert variant="warning" size="compact">
              <AlertTitle>
                <T>Relay warning</T>
              </AlertTitle>
              <AlertDescription>{relayStatus.warning}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        <SettingsRow
          title={gt`Relay backend`}
          description={
            relayStatus?.enabled
              ? relayStatus.lastSyncedAt
                ? gt`Active (${{ kind: relayStatus.kind }}) · Last synced ${{ time: formatRelativeTimeLabel(relayStatus.lastSyncedAt) }}.`
                : gt`Active (${{ kind: relayStatus.kind }}).`
              : gt`Off: machines sync directly when online together.`
          }
          control={
            <Select
              value={relayKind}
              disabled={relayReadOnly}
              onValueChange={(next) => {
                if (next === "none" || next === "folder" || next === "s3") setRelayKindDraft(next);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Relay backend`}>
                <SelectValue>
                  {relayKind === "none"
                    ? gt`Disabled`
                    : relayKind === "folder"
                      ? gt`Synced folder`
                      : gt`S3-compatible bucket`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end">
                <SelectItem value="none">{gt`Disabled`}</SelectItem>
                <SelectItem value="folder">{gt`Synced folder`}</SelectItem>
                <SelectItem value="s3">{gt`S3-compatible bucket`}</SelectItem>
              </SelectPopup>
            </Select>
          }
        />

        {relayKind === "folder" ? (
          <SettingsRow
            title={gt`Local relay folder`}
            description={gt`Stored per machine (for example your iCloud Drive or Syncthing folder path).`}
            control={
              <div className="flex items-center gap-2">
                <Input
                  size="sm"
                  value={folderPath}
                  onChange={(event) => setFolderPathDraft(event.target.value)}
                  placeholder="/Users/you/Library/Mobile Documents/com~apple~CloudDocs/onicode-sync"
                  aria-label={gt`Local relay folder`}
                  disabled={relayReadOnly}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={relayReadOnly}
                  onClick={() => void pickRelayFolder()}
                >
                  <FolderOpenIcon className="size-3.5" />
                  <T>Browse</T>
                </Button>
              </div>
            }
          />
        ) : null}

        {relayKind === "s3" ? (
          <div className="grid gap-3 px-4 py-3 sm:grid-cols-2">
            <div className="grid gap-1">
              <Label htmlFor="relay-s3-endpoint">
                <T>Endpoint URL</T>
              </Label>
              <Input
                id="relay-s3-endpoint"
                size="sm"
                value={s3Endpoint}
                onChange={(event) => setS3EndpointDraft(event.target.value)}
                placeholder="https://<account>.r2.cloudflarestorage.com"
                disabled={relayReadOnly}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="relay-s3-bucket">
                <T>Bucket</T>
              </Label>
              <Input
                id="relay-s3-bucket"
                size="sm"
                value={s3Bucket}
                onChange={(event) => setS3BucketDraft(event.target.value)}
                placeholder="onicode-profile-relay"
                disabled={relayReadOnly}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="relay-s3-region">
                <T>Region</T>
              </Label>
              <Input
                id="relay-s3-region"
                size="sm"
                value={s3Region}
                onChange={(event) => setS3RegionDraft(event.target.value)}
                placeholder="auto"
                disabled={relayReadOnly}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="relay-s3-prefix">
                <T>Prefix (optional)</T>
              </Label>
              <Input
                id="relay-s3-prefix"
                size="sm"
                value={s3Prefix}
                onChange={(event) => setS3PrefixDraft(event.target.value)}
                placeholder="profile/"
                disabled={relayReadOnly}
              />
            </div>
            <div className="grid gap-1">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="relay-s3-access-key">
                  <T>Access key ID</T>
                </Label>
                {hasRelayS3Credentials ? (
                  <Badge size="sm" variant="success">
                    <T>Saved</T>
                  </Badge>
                ) : null}
              </div>
              <Input
                id="relay-s3-access-key"
                size="sm"
                value={s3AccessKeyId}
                onChange={(event) => setS3AccessKeyId(event.target.value)}
                placeholder={hasRelayS3Credentials ? gt`Saved. Enter a new key to replace` : ""}
                autoComplete="off"
                disabled={relayReadOnly}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="relay-s3-secret-key">
                <T>Secret access key</T>
              </Label>
              <Input
                id="relay-s3-secret-key"
                size="sm"
                type="password"
                value={s3SecretAccessKey}
                onChange={(event) => setS3SecretAccessKey(event.target.value)}
                placeholder={hasRelayS3Credentials ? gt`Saved. Enter a new key to replace` : ""}
                autoComplete="new-password"
                disabled={relayReadOnly}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="relay-s3-session-token">
                <T>Session token (optional)</T>
              </Label>
              <Input
                id="relay-s3-session-token"
                size="sm"
                type="password"
                value={s3SessionToken}
                onChange={(event) => setS3SessionToken(event.target.value)}
                autoComplete="new-password"
                disabled={relayReadOnly}
              />
            </div>
            <div className="flex items-end pb-1">
              <label
                htmlFor="relay-s3-path-style"
                className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
              >
                <Checkbox
                  id="relay-s3-path-style"
                  checked={s3ForcePathStyle}
                  disabled={relayReadOnly}
                  onCheckedChange={(next) => setS3ForcePathStyleDraft(next === true)}
                />
                <span>
                  <T>Use path-style S3 URLs (MinIO / Garage)</T>
                </span>
              </label>
            </div>
          </div>
        ) : null}

        <div className="flex justify-end px-4 py-3">
          <Button
            size="sm"
            variant={relayKind === "none" ? "outline" : "default"}
            disabled={!canSubmitRelay}
            onClick={() => void handleSaveRelay()}
          >
            {savingRelay ? <Spinner size="sm" /> : null}
            {relayKind === "none" ? <T>Disable relay</T> : <T>Save relay</T>}
          </Button>
        </div>
      </SettingsSection>

      <SettingsSection
        id="sync-backup"
        title={gt`Encrypted backup (.oniprofile.enc)`}
        description={gt`Export live synced settings, memory, instructions, and bundles encrypted with your passphrase. Never includes local secrets, member keys, or local approvals.`}
      >
        <div className="grid gap-4 px-4 py-4 sm:grid-cols-2">
          <div className="flex flex-col gap-2.5 rounded-lg border border-border p-3.5">
            <h4 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <DownloadIcon aria-hidden className="size-4 text-muted-foreground" />
              <T>Export backup</T>
            </h4>
            <div className="grid gap-1.5">
              <Label htmlFor="backup-export-passphrase">
                <T>Passphrase (minimum 8 characters)</T>
              </Label>
              <Input
                id="backup-export-passphrase"
                size="sm"
                type="password"
                value={exportPassphrase}
                onChange={(event) => setExportPassphrase(event.target.value)}
                autoComplete="new-password"
                disabled={!inProfile || !canExportBackup || exporting}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="backup-export-confirm">
                <T>Confirm passphrase</T>
              </Label>
              <Input
                id="backup-export-confirm"
                size="sm"
                type="password"
                value={exportConfirm}
                onChange={(event) => setExportConfirm(event.target.value)}
                autoComplete="new-password"
                disabled={!inProfile || !canExportBackup || exporting}
              />
            </div>
            {exportPassphrase.length > 0 &&
            exportConfirm.length > 0 &&
            exportPassphrase !== exportConfirm ? (
              <p role="alert" className="text-xs text-destructive">
                <T>Passphrases do not match.</T>
              </p>
            ) : null}
            {lastExportStats ? (
              <p className="text-xs text-muted-foreground tabular-nums">
                {gt`Last export: ${{ entries: lastExportStats.entryCount }} entries, ${{ blobs: lastExportStats.blobCount }} blobs.`}
              </p>
            ) : null}
            <div className="mt-auto pt-1">
              <Button
                size="sm"
                variant="outline"
                disabled={
                  !inProfile ||
                  !canExportBackup ||
                  exporting ||
                  exportPassphrase.length < 8 ||
                  exportPassphrase !== exportConfirm
                }
                onClick={() => void handleExport()}
              >
                {exporting ? <Spinner size="sm" /> : <DownloadIcon className="size-3.5" />}
                <T>Export .oniprofile.enc</T>
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-2.5 rounded-lg border border-border p-3.5">
            <h4 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <UploadIcon aria-hidden className="size-4 text-muted-foreground" />
              <T>Import backup</T>
            </h4>
            <p className="text-xs text-muted-foreground">
              <T>
                Starts a new profile epoch from a backup file. Imported skills, plugins, MCP
                servers, and workflows wait for local approval before running.
              </T>
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept=".oniprofile.enc,application/octet-stream"
              className="sr-only"
              onChange={(event) => {
                setImportFile(event.target.files?.[0] ?? null);
              }}
            />
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={importDisabled}
                onClick={() => fileInputRef.current?.click()}
              >
                <HardDriveIcon className="size-3.5" />
                <T>Choose file…</T>
              </Button>
              <span className="min-w-0 truncate text-xs text-muted-foreground">
                {importFile ? importFile.name : gt`No file selected`}
              </span>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="backup-import-passphrase">
                <T>Backup passphrase</T>
              </Label>
              <Input
                id="backup-import-passphrase"
                size="sm"
                type="password"
                value={importPassphrase}
                onChange={(event) => setImportPassphrase(event.target.value)}
                autoComplete="current-password"
                disabled={importDisabled}
              />
            </div>
            <div className="mt-auto pt-1">
              <Button
                size="sm"
                disabled={
                  importDisabled || importFile === null || importPassphrase.trim().length === 0
                }
                onClick={() => void handleImport()}
              >
                {importing ? <Spinner size="sm" /> : <UploadIcon className="size-3.5" />}
                <T>Import backup</T>
              </Button>
            </div>
          </div>
        </div>
      </SettingsSection>
    </div>
  );
}

function RepoBindingsTab({
  environmentId,
  bindings,
  attentionItems,
  onRefresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly bindings: ReadonlyArray<RepoBindingRecord>;
  readonly attentionItems: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly detail: string;
  }>;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const allProjects = useProjects();
  const envProjects = allProjects.filter(
    (project) => project.environmentId === environmentId && !project.isScratch,
  );
  const canBind = useAtomValue(profileSyncEnvironment.bindRepo.permissionAtom(environmentId));
  const canUnlink = useAtomValue(profileSyncEnvironment.unlinkRepo.permissionAtom(environmentId));
  const bindRepo = useAtomCommand(profileSyncEnvironment.bindRepo, { reportFailure: false });
  const unlinkRepo = useAtomCommand(profileSyncEnvironment.unlinkRepo, { reportFailure: false });

  const [bindingProject, setBindingProject] = useState<{
    readonly projectId: ProjectId;
    readonly title: string;
    readonly currentKey: string;
  } | null>(null);
  const [repoScopeInput, setRepoScopeInput] = useState("");
  const [busyProjectId, setBusyProjectId] = useState<ProjectId | null>(null);

  const bindingByProject = new Map(bindings.map((record) => [record.projectId, record] as const));
  const repoPrompts = attentionItems.filter(
    (item) => item.kind === "repo_bind_prompt" || item.kind === "repo_remote_changed",
  );

  const handleConfirmBind = async () => {
    if (bindingProject === null || repoScopeInput.trim().length === 0) return;
    setBusyProjectId(bindingProject.projectId);
    const result = await bindRepo({
      environmentId,
      input: {
        projectId: bindingProject.projectId,
        repoScopeKey: repoScopeInput.trim(),
        boundVia: "manual",
      },
    });
    setBusyProjectId(null);
    if (result._tag === "Success") {
      setBindingProject(null);
      setRepoScopeInput("");
      onRefresh();
      toastManager.add({ type: "success", title: gt`Repository binding updated` });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not bind repository`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleUnlink = async (projectId: ProjectId) => {
    setBusyProjectId(projectId);
    const result = await unlinkRepo({
      environmentId,
      input: { projectId },
    });
    setBusyProjectId(null);
    if (result._tag === "Success") {
      onRefresh();
      toastManager.add({ type: "success", title: gt`Repository unlinked` });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not unlink repository`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {repoPrompts.map((prompt) => {
        const parsed = parseRepoPromptAttention(prompt.detail);
        if (!parsed.projectId || !parsed.repoScopeKey) return null;
        return (
          <UnboundRepoSyncBanner
            key={prompt.id}
            environmentId={environmentId}
            projectId={parsed.projectId as ProjectId}
            repoScopeKey={parsed.repoScopeKey}
            remoteChanged={prompt.kind === "repo_remote_changed"}
            onSettled={onRefresh}
          />
        );
      })}

      <SettingsSection
        id="sync-repo-bindings"
        title={gt`Sticky repository bindings`}
        description={gt`Checkouts bind explicitly to a repository key so changing git remotes can never silently pull another repo's synced settings, memory, or instructions.`}
      >
        {envProjects.length === 0 ? (
          <SettingsRow
            title={<T>No projects on this machine</T>}
            description={<T>Add a project checkout to manage its repository binding.</T>}
          />
        ) : (
          envProjects.map((project) => {
            const binding = bindingByProject.get(project.id);
            const boundKey = binding?.repoScopeKey ?? null;
            const busy = busyProjectId === project.id;
            return (
              <SettingsRow
                key={project.id}
                title={project.title}
                description={
                  boundKey ? (
                    <span className="flex flex-wrap items-center gap-1.5">
                      <code className="font-mono text-xs text-foreground">{boundKey}</code>
                      <Badge size="sm" variant="outline">
                        {binding?.boundVia}
                      </Badge>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <TriangleAlertIcon aria-hidden className="size-3.5" />
                      <T>Isolated (not bound to a synced repository)</T>
                    </span>
                  )
                }
                control={
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || !canBind}
                      onClick={() => {
                        setBindingProject({
                          projectId: project.id,
                          title: project.title,
                          currentKey: boundKey ?? "",
                        });
                        setRepoScopeInput(boundKey ?? "");
                      }}
                    >
                      <Link2Icon className="size-3" />
                      <T>Bind to…</T>
                    </Button>
                    {boundKey !== null ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy || !canUnlink}
                        onClick={() => void handleUnlink(project.id)}
                      >
                        <Unlink2Icon className="size-3" />
                        <T>Unlink</T>
                      </Button>
                    ) : null}
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      <Dialog
        open={bindingProject !== null}
        onOpenChange={(open) => {
          if (!open && busyProjectId === null) setBindingProject(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>
                Bind <Var>{bindingProject?.title ?? ""}</Var> to a repository
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Enter the shared repository scope key (for example github.com/owner/repo or
                github.com/owner/repo::subpath).
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-1.5">
              <Label htmlFor="bind-repo-scope-key">
                <T>Repository scope key</T>
              </Label>
              <Input
                id="bind-repo-scope-key"
                size="sm"
                value={repoScopeInput}
                onChange={(event) => setRepoScopeInput(event.target.value)}
                placeholder="github.com/org/repo"
                autoFocus
              />
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button
              variant="outline"
              disabled={busyProjectId !== null}
              onClick={() => setBindingProject(null)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              disabled={busyProjectId !== null || repoScopeInput.trim().length === 0}
              onClick={() => void handleConfirmBind()}
            >
              {busyProjectId !== null ? <Spinner size="sm" /> : null}
              <T>Bind repository</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
