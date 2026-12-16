import { useAtomValue } from "@effect/atom-react";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { environmentIdsKey } from "@onicode/client-runtime/state/environment-atom-list";
import {
  computeFleetDriftSummary,
  createPendingAlwaysOnStore,
  deriveProfileSyncHealth,
  humanizeMachineOverrideKey,
  isMemberReachable,
  memberTransportDisplayKind,
  resolveMemberAlwaysOnState,
  type ResolvedMemberAlwaysOnState,
} from "@onicode/client-runtime/state/profileSyncHealth";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  managedCapabilityDenial,
  ProfileMemberId,
  type EnvironmentId,
  type ProfileSyncMemberSummary,
  type ProfileSyncStatus,
} from "@onicode/contracts";
import { useNavigation } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, plural, part } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { StatusPill } from "../../components/StatusPill";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useProjects } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import {
  profileSyncEnvironment,
  profileSyncMembersListAtom,
  profileSyncStatusesAtom,
  refreshProfileSyncPeerQueries,
} from "../../state/profileSync";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { sortProfileSyncMembers } from "./profileSync.logic";
import { AutoAcceptedSkillUpdatesSection } from "./SettingsSyncAttentionRouteScreen";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const PROFILE_ADMIN_SCOPES = [
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
] as const;

const REACHABILITY_TICK_MS = 60_000;
const subscribeReachabilityClock = (onChange: () => void) => {
  const timer = setInterval(onChange, REACHABILITY_TICK_MS);
  return () => clearInterval(timer);
};
const getReachabilityClockBucket = () => Math.floor(Date.now() / REACHABILITY_TICK_MS);

export function SettingsSyncedMachinesRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const selectedIdsKey = environmentIdsKey(selectedTargets.map((target) => target.environmentId));
  const selectedStatuses = useAtomValue(profileSyncStatusesAtom(selectedIdsKey));
  const [activeMachineByProfile, setActiveMachineByProfile] = useState<
    Readonly<Record<string, EnvironmentId>>
  >({});

  // Group synced targets by profileId so we render one profile overview while still letting
  // the user switch between connected member machines for per-machine overrides, vaults, workflows, and leave.
  const displayedGroups = (() => {
    const byProfile = new Map<string, SettingsTarget[]>();
    const groups: Array<{
      readonly profileId: string | null;
      readonly targets: ReadonlyArray<SettingsTarget>;
    }> = [];
    for (let index = 0; index < selectedTargets.length; index += 1) {
      const target = selectedTargets[index]!;
      const statusResult = selectedStatuses[index];
      const profileId =
        statusResult !== undefined && AsyncResult.isSuccess(statusResult)
          ? statusResult.value.profileId
          : null;
      if (profileId !== null) {
        let bucket = byProfile.get(profileId);
        if (bucket === undefined) {
          bucket = [];
          byProfile.set(profileId, bucket);
          groups.push({ profileId, targets: bucket });
        }
        bucket.push(target);
      } else {
        groups.push({ profileId: null, targets: [target] });
      }
    }
    return groups;
  })();

  return (
    <SettingsScreen title={gt`Synced machines`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <Text className="px-2 text-sm text-foreground-muted">
          <T>
            Sync settings, encrypted credentials, instructions, memory, skills, plugins, MCP
            servers, and workflows across your machines. Joining a profile adopts the shared profile
            cleanly with no separate per-machine overrides.
          </T>
        </Text>
        {displayedGroups.length === 0 ? (
          <EmptyState
            variant="plain"
            title={gt`No connected environments`}
            detail={gt`Connect a machine in Environments to create or join a sync profile.`}
          />
        ) : (
          displayedGroups.map((group) => {
            const chosenId =
              group.profileId !== null ? activeMachineByProfile[group.profileId] : undefined;
            const activeEnv =
              group.targets.find((target) => target.environmentId === chosenId) ??
              group.targets[0]!;
            const groupProfileId = group.profileId;
            return (
              <View key={groupProfileId ?? activeEnv.environmentId} className="gap-4">
                {groupProfileId !== null && group.targets.length > 1 ? (
                  <View className="flex-row flex-wrap gap-2 px-1">
                    {group.targets.map((memberTarget) => {
                      const selected = memberTarget.environmentId === activeEnv.environmentId;
                      return (
                        <Button
                          key={memberTarget.environmentId}
                          label={memberTarget.label}
                          tone={selected ? "primary" : "secondary"}
                          size="compact"
                          onPress={() =>
                            setActiveMachineByProfile((prev) => ({
                              ...prev,
                              [groupProfileId]: memberTarget.environmentId,
                            }))
                          }
                        />
                      );
                    })}
                  </View>
                ) : null}
                <EnvironmentSyncSection
                  key={activeEnv.environmentId}
                  environment={activeEnv}
                  allConnected={availableTargets}
                  showMachineTitle={displayedGroups.length > 1}
                />
              </View>
            );
          })
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function memberPlatformIcon(member: ProfileSyncMemberSummary): AppSymbolName {
  if (member.alwaysOn) return "server.rack";
  if (member.platform?.os === "darwin") return "laptopcomputer";
  return "desktopcomputer";
}

function EnvironmentSyncSection(props: {
  readonly environment: SettingsTarget;
  readonly allConnected: ReadonlyArray<SettingsTarget>;
  readonly showMachineTitle: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation();
  const { environment, allConnected } = props;
  const { environmentId } = environment;

  const statusQuery = useEnvironmentQuery(
    profileSyncEnvironment.status({ environmentId, input: {} }),
  );
  const status = statusQuery.data;
  const joined = status?.profileId != null;

  const membersQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.members({ environmentId, input: {} }) : null,
  );
  const attentionQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.attention({ environmentId, input: {} }) : null,
  );
  const overridesQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.machineOverrides({ environmentId, input: {} }) : null,
  );
  const memberDigestsQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.memberDigests({ environmentId, input: {} }) : null,
  );
  const memberExecTrustQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.memberExecTrust({ environmentId, input: {} }) : null,
  );
  const repoBindingsQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.repoBindings({ environmentId, input: {} }) : null,
  );
  const remoteSchedulesQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.remoteSchedules({ environmentId, input: {} }) : null,
  );
  const workflowsQuery = useEnvironmentQuery(
    joined && environment.serverConfig.settings.workflowsEnabled
      ? serverEnvironment.workflowsLive({ environmentId, input: {} })
      : null,
  );

  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const allProjects = useProjects();

  const otherCapable = allConnected.filter((entry) => entry.environmentId !== environmentId);
  const otherCapableKey = environmentIdsKey(otherCapable.map((entry) => entry.environmentId));
  const otherStatuses = useAtomValue(profileSyncStatusesAtom(otherCapableKey));
  const otherMembersResults = useAtomValue(profileSyncMembersListAtom(otherCapableKey));
  const admitterPermitted = useEnvironmentsWithScope(otherCapable, PROFILE_ADMIN_SCOPES);
  const alwaysOnPermitted = useEnvironmentsWithScope(allConnected, AuthSettingsWriteScope);

  const [trustAdmitterDraft, setTrustAdmitterDraft] = useState(true);
  const canReconcile = useAtomValue(profileSyncEnvironment.reconcile.permissionAtom(environmentId));
  const canCreate = useAtomValue(profileSyncEnvironment.create.permissionAtom(environmentId));
  const canPrepareJoin = useAtomValue(
    profileSyncEnvironment.prepareJoin.permissionAtom(environmentId),
  );
  const canCompleteJoin = useAtomValue(
    profileSyncEnvironment.completeJoin.permissionAtom(environmentId, {
      trustAdmitter: trustAdmitterDraft,
    }),
  );
  const canRemoveMember = useAtomValue(
    profileSyncEnvironment.removeMember.permissionAtom(environmentId),
  );
  const canLeave = useAtomValue(profileSyncEnvironment.leave.permissionAtom(environmentId));
  const canResolveDispute = useAtomValue(
    profileSyncEnvironment.resolveDispute.permissionAtom(environmentId),
  );
  const canResetOverride = useAtomValue(
    profileSyncEnvironment.resetToShared.permissionAtom(environmentId),
  );
  const canResetAllOverrides = useAtomValue(
    profileSyncEnvironment.resetAllToShared.permissionAtom(environmentId),
  );
  const canSetCredentialSync = useAtomValue(
    profileSyncEnvironment.setCredentialSync.permissionAtom(environmentId),
  );
  const canSetAlwaysOn = useAtomValue(
    profileSyncEnvironment.setAlwaysOn.permissionAtom(environmentId),
  );
  const canGrantMemberExecTrust = useAtomValue(
    profileSyncEnvironment.setMemberExecTrust.permissionAtom(environmentId, { enabled: true }),
  );
  const canRevokeMemberExecTrust = useAtomValue(
    profileSyncEnvironment.setMemberExecTrust.permissionAtom(environmentId, { enabled: false }),
  );
  const canUnlinkRepo = useAtomValue(
    profileSyncEnvironment.unlinkRepo.permissionAtom(environmentId),
  );

  const reconcileCmd = useAtomCommand(profileSyncEnvironment.reconcile, { reportFailure: false });
  const createCmd = useAtomCommand(profileSyncEnvironment.create, { reportFailure: false });
  const prepareJoinCmd = useAtomCommand(profileSyncEnvironment.prepareJoin, {
    reportFailure: false,
  });
  const admitCmd = useAtomCommand(profileSyncEnvironment.admit, { reportFailure: false });
  const completeJoinCmd = useAtomCommand(profileSyncEnvironment.completeJoin, {
    reportFailure: false,
  });
  const leaveCmd = useAtomCommand(profileSyncEnvironment.leave, { reportFailure: false });
  const resolveDisputeCmd = useAtomCommand(profileSyncEnvironment.resolveDispute, {
    reportFailure: false,
  });
  const resetToSharedCmd = useAtomCommand(profileSyncEnvironment.resetToShared, {
    reportFailure: false,
  });
  const setMemberExecTrustCmd = useAtomCommand(profileSyncEnvironment.setMemberExecTrust, {
    reportFailure: false,
  });
  const resetAllToSharedCmd = useAtomCommand(profileSyncEnvironment.resetAllToShared, {
    reportFailure: false,
  });
  const setCredentialSyncCmd = useAtomCommand(profileSyncEnvironment.setCredentialSync, {
    reportFailure: false,
  });
  const setAlwaysOnCmd = useAtomCommand(profileSyncEnvironment.setAlwaysOn, {
    reportFailure: false,
  });
  const unlinkRepoCmd = useAtomCommand(profileSyncEnvironment.unlinkRepo, {
    reportFailure: false,
  });

  const [profileNameDraft, setProfileNameDraft] = useState("");
  const [alwaysOnDraft, setAlwaysOnDraft] = useState<boolean | undefined>(undefined);
  const effectiveAlwaysOnDraft =
    alwaysOnDraft ?? environment.serverConfig.environment.alwaysOn === true;
  const reachabilityClockBucket = useSyncExternalStore(
    subscribeReachabilityClock,
    getReachabilityClockBucket,
    getReachabilityClockBucket,
  );
  const reachabilityNowMs = reachabilityClockBucket * REACHABILITY_TICK_MS;
  const [busyAction, setBusyAction] = useState<string | null>(null);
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
  const [joinProgress, setJoinProgress] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const members = sortProfileSyncMembers(membersQuery.data?.members ?? []);
  const connectedEnvironmentIds = new Set(allConnected.map((target) => target.environmentId));
  const connectedEnvById = new Map(allConnected.map((target) => [target.environmentId, target]));
  const peerStatusByEnvironment = new Map<EnvironmentId, ProfileSyncStatus>();
  const selfAlwaysOnByMemberId = new Map<ProfileMemberId, boolean>();
  for (let index = 0; index < otherCapable.length; index += 1) {
    const otherTarget = otherCapable[index]!;
    const statusResult = otherStatuses[index];
    const peerStatus = statusResult ? AsyncResult.getOrElse(statusResult, () => null) : null;
    if (peerStatus !== null) {
      peerStatusByEnvironment.set(otherTarget.environmentId, peerStatus);
    }
    const membersResult = otherMembersResults[index];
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
  for (const member of members) {
    const pendingOverride = optimisticAlwaysOnByMember.get(member.memberId);
    const resolved = resolveMemberAlwaysOnState({
      activeEnvironmentId: environmentId,
      activeProfileId: status?.profileId ?? null,
      member,
      connectedEnvironmentIds,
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

  const sectionTitle = (label: string) =>
    props.showMachineTitle ? `${environment.label} · ${label}` : label;

  if (status === null) {
    if (statusQuery.error !== null) {
      return (
        <SettingsSection {...(props.showMachineTitle ? { title: environment.label } : {})}>
          <View className="gap-3 p-4">
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {statusQuery.error}
            </Text>
            <Button
              label={gt`Try again`}
              tone="secondary"
              size="compact"
              onPress={statusQuery.refresh}
            />
          </View>
        </SettingsSection>
      );
    }
    return (
      <SettingsSection {...(props.showMachineTitle ? { title: environment.label } : {})}>
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>Loading sync status…</T>
        </Text>
      </SettingsSection>
    );
  }

  if (status.policyDeniedReason !== undefined) {
    return (
      <SettingsSection {...(props.showMachineTitle ? { title: environment.label } : {})}>
        <View className="gap-1.5 p-4">
          <Text className="font-oni-medium text-base text-foreground">
            <T>Sync disabled by policy</T>
          </Text>
          <Text className="text-sm text-foreground-muted">{status.policyDeniedReason}</Text>
        </View>
      </SettingsSection>
    );
  }

  const handleCreateProfile = async () => {
    const trimmed = profileNameDraft.trim();
    if (!canCreate || busyAction !== null || trimmed.length === 0) return;
    setBusyAction("create");
    setError(null);
    setNotice(null);
    const result = await createCmd({
      environmentId,
      input: {
        profileName: trimmed,
        ...(alwaysOnDraft !== undefined ? { alwaysOn: alwaysOnDraft } : {}),
        syncCredentials: true,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      setProfileNameDraft("");
      setNotice(gt`Created sync profile "${{ name: trimmed }}".`);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not create sync profile.`,
      );
    }
  };

  const handleBrokeredJoin = async (
    admitter: SettingsTarget,
    admitterStatus: ProfileSyncStatus,
  ) => {
    if (busyAction !== null || !canPrepareJoin || !canCompleteJoin) return;
    setBusyAction(`join:${admitter.environmentId}`);
    setError(null);
    setNotice(null);
    setJoinProgress(gt`Preparing identity on ${{ machine: environment.label }}…`);
    const prepared = await prepareJoinCmd({ environmentId, input: {} });
    if (prepared._tag !== "Success") {
      setBusyAction(null);
      setJoinProgress(null);
      if (!isAtomCommandInterrupted(prepared)) {
        const cause = squashAtomCommandFailure(prepared);
        setError(
          cause instanceof Error
            ? (errorDisplayMessage(cause, messages) ?? cause.message)
            : gt`Could not prepare this machine to join.`,
        );
      }
      return;
    }

    setJoinProgress(gt`Admitting via ${{ admitter: admitter.label }}…`);
    const admitted = await admitCmd({
      environmentId: admitter.environmentId,
      input: {
        candidate: prepared.value,
        ...(alwaysOnDraft !== undefined ? { alwaysOn: alwaysOnDraft } : {}),
      },
    });
    if (admitted._tag !== "Success") {
      setBusyAction(null);
      setJoinProgress(null);
      if (!isAtomCommandInterrupted(admitted)) {
        const cause = squashAtomCommandFailure(admitted);
        setError(
          cause instanceof Error
            ? (errorDisplayMessage(cause, messages) ?? cause.message)
            : gt`${{ admitter: admitter.label }} could not admit this machine.`,
        );
      }
      return;
    }

    setJoinProgress(gt`Completing join on ${{ machine: environment.label }}…`);
    const completed = await completeJoinCmd({
      environmentId,
      input: {
        bundle: admitted.value,
        ...(alwaysOnDraft !== undefined ? { alwaysOn: alwaysOnDraft } : {}),
        keepLocalOverrides: false,
        trustAdmitter: trustAdmitterDraft,
      },
    });
    setBusyAction(null);
    setJoinProgress(null);
    if (completed._tag === "Success") {
      setNotice(
        gt`Joined "${{ name: admitterStatus.profileName ?? gt`Sync profile` }}" via ${{ admitter: admitter.label }}.`,
      );
      return;
    }
    if (!isAtomCommandInterrupted(completed)) {
      const cause = squashAtomCommandFailure(completed);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not complete join.`,
      );
    }
  };

  const handleSyncNow = async () => {
    if (!canReconcile || busyAction !== null) return;
    setBusyAction("reconcile");
    setError(null);
    setNotice(null);
    const result = await reconcileCmd({ environmentId, input: { force: true } });
    setBusyAction(null);
    if (result._tag === "Success") {
      refreshProfileSyncPeerQueries(otherCapable.map((target) => target.environmentId));
      const r = result.value;
      setNotice(
        gt`Synced ${{ peers: r.syncedPeers }} peers, merged ${{ entries: r.mergedEntries }} updates.`,
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Sync failed. Try again.`,
      );
    }
  };

  const handleLeaveProfile = () => {
    if (!canLeave || busyAction !== null) return;
    Dialog.confirm({
      title: gt`Leave sync profile?`,
      message: gt`${{ machine: environment.label }} will stop syncing with other machines. Your current settings, instructions, memory, skills, and plugins remain intact locally.`,
      confirmText: gt`Leave profile`,
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setBusyAction("leave");
          setError(null);
          setNotice(null);
          const result = await leaveCmd({
            environmentId,
            input: { flattenToLocal: true },
          });
          setBusyAction(null);
          if (result._tag === "Success") {
            setNotice(gt`Left sync profile. Local settings were kept.`);
            return;
          }
          if (!isAtomCommandInterrupted(result)) {
            const cause = squashAtomCommandFailure(result);
            setError(
              cause instanceof Error
                ? (errorDisplayMessage(cause, messages) ?? cause.message)
                : gt`Could not leave sync profile.`,
            );
          }
        })();
      },
    });
  };

  const handleResolveDispute = async (
    targetMemberId: ProfileMemberId,
    decision: "keep" | "remove",
  ) => {
    if (!canResolveDispute || busyAction !== null) return;
    setBusyAction(`dispute:${targetMemberId}:${decision}`);
    setError(null);
    const result = await resolveDisputeCmd({
      environmentId,
      input: { targetMemberId, decision },
    });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not resolve membership dispute.`,
      );
    }
  };

  const handleToggleMemberExecTrust = async (
    originMemberId: ProfileMemberId,
    label: string,
    enabled: boolean,
  ) => {
    const allowed = enabled ? canGrantMemberExecTrust : canRevokeMemberExecTrust;
    if (!allowed || busyAction !== null) return;
    setBusyAction(`trust:${originMemberId}`);
    setError(null);
    const result = await setMemberExecTrustCmd({
      environmentId,
      input: { originMemberId, enabled },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      setNotice(
        enabled
          ? gt`Trusted automatic updates from ${{ machine: label }}.`
          : gt`Revoked automatic updates from ${{ machine: label }}.`,
      );
      memberExecTrustQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not update machine trust.`,
      );
    }
  };

  const handleResetOverride = async (ns: string, key: string) => {
    if (!canResetOverride || busyAction !== null) return;
    setBusyAction(`override:${ns}:${key}`);
    setError(null);
    const result = await resetToSharedCmd({ environmentId, input: { ns, key } });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not reset override to shared.`,
      );
    }
  };

  const handleResetAllOverrides = async () => {
    if (!canResetAllOverrides || busyAction !== null) return;
    setBusyAction("reset-all-overrides");
    setError(null);
    setNotice(null);
    const result = await resetAllToSharedCmd({ environmentId, input: {} });
    setBusyAction(null);
    if (result._tag === "Success") {
      setNotice(gt`Local overrides cleared. This machine now follows the shared profile.`);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not clear local overrides.`,
      );
    }
  };

  const handleToggleAlwaysOn = async (
    member: ProfileSyncMemberSummary,
    alwaysOn: boolean,
    authoritativeAlwaysOn: boolean,
  ) => {
    const targetEnvId = member.isSelf ? environmentId : member.environmentId;
    const activeProfileId = status?.profileId ?? null;
    const allowed = member.isSelf ? canSetAlwaysOn : alwaysOnPermitted.has(targetEnvId);
    if (!allowed || busyAction !== null) return;
    setBusyAction(`always-on:${member.memberId}`);
    setError(null);
    setNotice(null);
    const result = await setAlwaysOnCmd({
      environmentId: targetEnvId,
      input: {
        alwaysOn,
        ...(activeProfileId !== null ? { expectedProfileId: activeProfileId } : {}),
        expectedMemberId: member.memberId,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      if (
        result.value.memberId !== member.memberId ||
        (activeProfileId !== null && result.value.profileId !== activeProfileId)
      ) {
        membersQuery.refresh();
        setError(gt`This machine's sync membership changed. Refresh and try again.`);
        return;
      }
      alwaysOnStore.set(member.memberId, result.value.alwaysOn, authoritativeAlwaysOn);
      if (targetEnvId === environmentId) {
        membersQuery.refresh();
      } else if (canReconcile) {
        void reconcileCmd({
          environmentId,
          input: { memberId: member.memberId, force: false },
        }).finally(() => {
          membersQuery.refresh();
        });
      } else {
        membersQuery.refresh();
      }
      setNotice(
        result.value.alwaysOn
          ? gt`Marked ${{ machine: member.label }} as always-on hub.`
          : gt`Disabled always-on hub for ${{ machine: member.label }}.`,
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not update always-on hub setting.`,
      );
    }
  };

  const handleToggleCredentialSync = async (enabled: boolean) => {
    if (!canSetCredentialSync || busyAction !== null) return;
    setBusyAction("credential-sync");
    setError(null);
    setNotice(null);
    const result = await setCredentialSyncCmd({ environmentId, input: { enabled } });
    setBusyAction(null);
    if (result._tag === "Success") {
      setNotice(
        enabled
          ? gt`End-to-end encrypted credential sync enabled.`
          : gt`Credential sync paused. Existing machines keep their local credentials.`,
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not update credential sync setting.`,
      );
    }
  };

  const handleUnlinkRepo = (projectId: EnvironmentTargetProjectId, title: string) => {
    if (!canUnlinkRepo || busyAction !== null) return;
    Dialog.confirm({
      title: gt`Unlink repository sync?`,
      message: gt`${{ project: title }} will keep its local settings and stop inheriting shared repository settings or instructions.`,
      confirmText: gt`Unlink`,
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setBusyAction(`unlink:${projectId}`);
          setError(null);
          const result = await unlinkRepoCmd({ environmentId, input: { projectId } });
          setBusyAction(null);
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            const cause = squashAtomCommandFailure(result);
            setError(
              cause instanceof Error
                ? (errorDisplayMessage(cause, messages) ?? cause.message)
                : gt`Could not unlink repository.`,
            );
          }
        })();
      },
    });
  };

  if (!joined) {
    const joinableAdmitters = otherCapable.flatMap((admitter, index) => {
      const result = otherStatuses[index];
      if (
        result === undefined ||
        !AsyncResult.isSuccess(result) ||
        result.value.profileId === null
      ) {
        return [];
      }
      return [
        {
          admitter,
          status: result.value,
          permitted:
            canPrepareJoin && canCompleteJoin && admitterPermitted.has(admitter.environmentId),
        },
      ];
    });

    return (
      <View className="gap-5">
        {error !== null ? (
          <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
        {notice !== null ? (
          <Text className="px-2 text-sm text-foreground-muted">{notice}</Text>
        ) : null}

        <SettingsSection
          title={sectionTitle(gt`Create sync profile`)}
          footer={gt`Starts a new sync profile on ${{ machine: environment.label }}. Other machines can join from this phone afterwards.`}
        >
          <View className="gap-3 p-4">
            <AppTextInput
              accessibilityLabel={gt`Profile name`}
              placeholder={gt`My machines`}
              value={profileNameDraft}
              onChangeText={setProfileNameDraft}
              editable={canCreate && busyAction === null}
              returnKeyType="done"
              onSubmitEditing={() => void handleCreateProfile()}
              className="min-h-11 rounded-xl border-continuous bg-card px-3 text-base text-foreground"
            />
            <Button
              label={gt`Create profile`}
              icon="plus"
              tone="primary"
              fullWidth
              disabled={!canCreate || profileNameDraft.trim().length === 0 || busyAction !== null}
              loading={busyAction === "create"}
              onPress={() => void handleCreateProfile()}
            />
          </View>
          <View className="border-t border-border-subtle">
            <SettingsSwitchRow
              icon="server.rack"
              label={gt`Always-on hub machine`}
              subtitle={gt`Turn on for desktops or servers that stay online so laptops sync through them.`}
              value={effectiveAlwaysOnDraft}
              disabled={busyAction !== null}
              onValueChange={setAlwaysOnDraft}
            />
          </View>
        </SettingsSection>

        <SettingsSection
          title={sectionTitle(gt`Join an existing profile`)}
          footer={gt`Client-brokered join verifies both machines directly using your session permissions.`}
        >
          {joinProgress !== null ? (
            <Text className="px-4 py-3 text-sm text-foreground-muted">{joinProgress}</Text>
          ) : null}
          {joinableAdmitters.length > 0 ? (
            <View className="border-b border-border-subtle">
              <SettingsSwitchRow
                icon="exclamationmark.shield"
                label={gt`Trust source machine for auto-apply`}
                subtitle={gt`Automatically apply skills, plugins, MCP servers, and workflows from the machine that admits this host.`}
                value={trustAdmitterDraft}
                disabled={busyAction !== null}
                onValueChange={setTrustAdmitterDraft}
              />
            </View>
          ) : null}
          {joinableAdmitters.length === 0 ? (
            <Text className="px-4 py-3 text-sm text-foreground-muted">
              <T>
                No other connected machine belongs to a sync profile yet. Create one above, or
                connect an already-synced machine.
              </T>
            </Text>
          ) : (
            joinableAdmitters.map(({ admitter, status: admitterStatus, permitted }, index) => (
              <View
                key={admitter.environmentId}
                {...(index > 0 ? { className: "border-t border-border-subtle" } : {})}
              >
                <ListActionRow
                  icon="arrow.triangle.2.circlepath"
                  label={gt`Join "${{ profile: admitterStatus.profileName ?? gt`Sync profile` }}"`}
                  description={
                    permitted
                      ? gt`Admit ${{ target: environment.label }} via ${{ admitter: admitter.label }}`
                      : gt`Needs access, settings, and provider permissions on both machines.`
                  }
                  disabled={!permitted || busyAction !== null}
                  loading={busyAction === `join:${admitter.environmentId}`}
                  onPress={() => void handleBrokeredJoin(admitter, admitterStatus)}
                />
              </View>
            ))
          )}
        </SettingsSection>
      </View>
    );
  }

  const selfMember = members.find((member) => member.isSelf) ?? null;
  const relayEnabled = status.relay?.enabled === true && status.relayUsable !== false;
  const syncHealth = deriveProfileSyncHealth(
    status,
    members,
    connectedEnvironmentIds,
    reachabilityNowMs,
  );
  const attentionItems = attentionQuery.data?.items ?? [];
  const disputeItems = attentionItems.filter(
    (item) => item.kind === "mutual_removal" || item.kind === "duplicate_replica",
  );
  const providers = providersByEnvironment.get(environmentId) ?? [];
  const unsignedProvidersCount = providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      provider.setup?.canAuthenticate === true &&
      provider.auth.status !== "authenticated",
  ).length;
  const nonDuplicateAttentionCount =
    attentionQuery.data !== null
      ? attentionItems.filter(
          (item) => item.kind !== "approval" && item.kind !== "provider_sign_in",
        ).length
      : Math.max(0, status.attentionCount - status.pendingApprovalCount);
  const totalAttentionCount =
    status.pendingApprovalCount + nonDuplicateAttentionCount + unsignedProvidersCount;
  const machineOverrides = overridesQuery.data?.overrides ?? [];
  const activeBindings = (repoBindingsQuery.data?.bindings ?? []).filter(
    (binding) => binding.repoScopeKey !== null && binding.boundVia !== "unlinked",
  );
  const remoteSchedules = remoteSchedulesQuery.data?.schedules ?? [];
  const workflowDefinitions = workflowsQuery.data?.workflows ?? [];
  const projectsById = new Map(
    allProjects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project]),
  );
  const offersSecretBroker =
    environment.serverConfig?.environment.capabilities.secretBroker === true;
  const trustedMemberIds = new Set<ProfileMemberId>(
    (memberExecTrustQuery.data?.grants ?? []).map((grant) => grant.originMemberId),
  );
  const trustPolicyDeniedReason = memberExecTrustQuery.data?.policyDeniedReason;
  const fleetDrift = computeFleetDriftSummary(memberDigestsQuery.data?.digests ?? []);

  return (
    <View className="gap-5">
      {error !== null ? (
        <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {notice !== null ? (
        <Text className="px-2 text-sm text-foreground-muted">{notice}</Text>
      ) : null}

      {status.clockState !== "ok" ? (
        <View className="gap-1.5 rounded-2xl border border-warning-foreground/30 bg-warning p-4">
          <View className="flex-row items-center gap-2">
            <SymbolView name="clock" size={18} tintColorClassName="accent-warning-foreground" />
            <Text className="min-w-0 flex-1 font-oni-semibold text-base text-warning-foreground">
              {status.clockState === "ahead"
                ? gt`System clock is ahead`
                : gt`System clock may be behind`}
            </Text>
          </View>
          <Text className="text-sm text-warning-foreground">
            {status.clockState === "ahead"
              ? gt`Sync publishing on ${{ machine: environment.label }} is paused because its clock is more than 5 minutes ahead of peers. Fix system time to resume syncing.`
              : gt`Entries from multiple peers appear dated in the future on ${{ machine: environment.label }}. Check automatic date and time (NTP) on this machine.`}
          </Text>
        </View>
      ) : null}

      {disputeItems.length > 0 ? (
        <SettingsSection
          title={sectionTitle(gt`Action required`)}
          footer={gt`Resolve membership disputes locally so syncing can resume for affected entries.`}
        >
          {disputeItems.map((item, index) => {
            const disputedMember =
              members.find(
                (member) =>
                  member.status === "disputed" &&
                  (String(member.memberId) === item.key ||
                    item.key.includes(String(member.memberId))),
              ) ?? members.find((member) => member.status === "disputed");
            const targetMemberId =
              disputedMember?.memberId ??
              (item.kind === "mutual_removal" && item.key.trim().length > 0
                ? ProfileMemberId.make(item.key.trim())
                : null);

            return (
              <View
                key={item.id}
                className={index > 0 ? "gap-3 border-t border-border-subtle p-4" : "gap-3 p-4"}
              >
                <View className="flex-row items-center gap-2">
                  <SymbolView
                    name="exclamationmark.triangle"
                    size={16}
                    tintColorClassName="accent-danger-foreground"
                  />
                  <Text className="min-w-0 flex-1 font-oni-medium text-base text-foreground">
                    {item.kind === "mutual_removal"
                      ? gt`Mutual removal dispute`
                      : gt`Duplicate replica detected`}
                  </Text>
                </View>
                <Text className="text-sm text-foreground-muted">{item.detail}</Text>
                {item.kind === "mutual_removal" && targetMemberId !== null ? (
                  <View className="flex-row flex-wrap gap-2">
                    <Button
                      label={gt`Keep`}
                      tone="secondary"
                      size="compact"
                      disabled={!canResolveDispute || busyAction !== null}
                      loading={busyAction === `dispute:${targetMemberId}:keep`}
                      onPress={() => void handleResolveDispute(targetMemberId, "keep")}
                    />
                    <Button
                      label={gt`Remove`}
                      tone="danger"
                      size="compact"
                      disabled={!canResolveDispute || busyAction !== null}
                      loading={busyAction === `dispute:${targetMemberId}:remove`}
                      onPress={() => void handleResolveDispute(targetMemberId, "remove")}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </SettingsSection>
      ) : null}

      <SettingsSection title={sectionTitle(status.profileName ?? gt`Sync profile`)}>
        <View className="gap-1.5 p-4">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="min-w-0 flex-1 font-oni-semibold text-base text-foreground">
              {status.profileName ?? selfMember?.label ?? environment.label}
            </Text>
            <StatusPill
              size="compact"
              label={
                syncHealth.totalPeerCount === 0
                  ? gt`Ready`
                  : syncHealth.allPeersReachable
                    ? gt`Synced · ${{ count: syncHealth.activeMemberCount }} machines`
                    : syncHealth.reachablePeerCount > 0
                      ? gt`${{ reachable: syncHealth.reachablePeerCount + 1 }}/${{ total: syncHealth.activeMemberCount }} reachable`
                      : gt`Waiting for peer`
              }
              pillClassName={
                syncHealth.totalPeerCount === 0 || syncHealth.allPeersReachable
                  ? "bg-adaptive-emerald-500-a12-a16"
                  : "bg-subtle"
              }
              textClassName={
                syncHealth.totalPeerCount === 0 || syncHealth.allPeersReachable
                  ? "text-adaptive-emerald-700-300"
                  : "text-foreground-secondary"
              }
            />
          </View>
          <Text className="text-sm text-foreground-muted">
            {status.lastReconciledAt !== null ? (
              <T>
                Last synced <RelativeTime timestamp={status.lastReconciledAt} />
              </T>
            ) : (
              <T>Not reconciled yet</T>
            )}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt`${plural(
              { count: status.memberCount },
              {
                one: part`${{ count: status.memberCount }} active machine`,
                other: part`${{ count: status.memberCount }} active machines`,
              },
            )} · ${{ size: formatBytes(status.blobBytes, locale, messages) }} synced assets`}
          </Text>
          {status.coverage !== undefined ? (
            <Text className="text-xs text-foreground-muted">
              {gt`${{ syncedSettings: status.coverage.settings.synced }} of ${{ totalSettings: status.coverage.settings.synced + status.coverage.settings.local + status.coverage.settings.held }} settings synced · ${{ bound: status.coverage.repos.bound }} repos linked`}
            </Text>
          ) : null}
        </View>
        <View className="border-t border-border-subtle">
          <SettingsSwitchRow
            icon={{ ios: "lock", android: "lock" }}
            label={gt`Sync credentials (E2EE)`}
            subtitle={
              status.syncCredentials === true
                ? status.syncedCredentialCount !== undefined && status.syncedCredentialCount > 0
                  ? gt`${plural(
                      { count: status.syncedCredentialCount },
                      {
                        one: part`${{ count: status.syncedCredentialCount }} encrypted credential synced across machines.`,
                        other: part`${{ count: status.syncedCredentialCount }} encrypted credentials synced across machines.`,
                      },
                    )}`
                  : gt`Provider keys, OAuth tokens, and MCP secrets sync end-to-end encrypted.`
                : gt`Paused. New credential changes stay on this machine.`
            }
            value={status.syncCredentials === true}
            disabled={!canSetCredentialSync || busyAction !== null}
            onValueChange={(next) => void handleToggleCredentialSync(next)}
          />
        </View>
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="arrow.clockwise"
            label={gt`Sync now`}
            disabled={!canReconcile || busyAction !== null}
            loading={busyAction === "reconcile"}
            onPress={() => void handleSyncNow()}
          />
        </View>
        <View className="border-t border-border-subtle">
          <ListRow
            icon="exclamationmark.shield"
            label={gt`Needs attention & approvals`}
            description={
              totalAttentionCount > 0
                ? gt`${plural(
                    { count: totalAttentionCount },
                    {
                      one: part`${{ count: totalAttentionCount }} item waiting on ${{ machine: environment.label }}`,
                      other: part`${{ count: totalAttentionCount }} items waiting on ${{ machine: environment.label }}`,
                    },
                  )}`
                : gt`No pending approvals or alerts`
            }
            {...(totalAttentionCount > 0
              ? {
                  badge: (
                    <StatusPill
                      size="compact"
                      label={`${totalAttentionCount}`}
                      pillClassName="bg-warning"
                      textClassName="text-warning-foreground"
                    />
                  ),
                }
              : {})}
            onPress={() => navigation.navigate("SettingsSyncAttention", { environmentId })}
          />
        </View>
        {offersSecretBroker ? (
          <View className="border-t border-border-subtle">
            <ListRow
              icon={{ ios: "lock", android: "lock" }}
              label={gt`Secrets`}
              description={gt`Manage Bitwarden broker and active leases on ${{ machine: environment.label }}.`}
              onPress={() => navigation.navigate("SettingsSecretProviders", { environmentId })}
            />
          </View>
        ) : null}
      </SettingsSection>

      <SettingsSection
        title={sectionTitle(gt`Machines in profile`)}
        footer={gt`Remove a lost or retired machine to immediately revoke its sync access, sessions, and peer links across the fleet.`}
      >
        {members.length === 0 ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            {membersQuery.isPending ? gt`Loading machines…` : gt`No members found.`}
          </Text>
        ) : (
          members.map((member, index) => {
            const resolvedAlwaysOn =
              resolvedAlwaysOnByMemberId.get(member.memberId) ??
              resolveMemberAlwaysOnState({
                activeEnvironmentId: environmentId,
                activeProfileId: status.profileId,
                member,
                connectedEnvironmentIds,
                peerStatusByEnvironmentId: peerStatusByEnvironment,
                selfAlwaysOnByMemberId,
                pendingOverride: optimisticAlwaysOnByMember.get(member.memberId),
              });
            const targetEnvId = resolvedAlwaysOn.targetEnvironmentId;
            const targetConnected = resolvedAlwaysOn.targetConnected;
            const targetEnv = connectedEnvById.get(targetEnvId);
            const targetSyncPolicyDenial = member.isSelf
              ? (status.policyDeniedReason ??
                managedCapabilityDenial(environment.serverConfig.managedPolicy, "profileSync"))
              : (peerStatusByEnvironment.get(targetEnvId)?.policyDeniedReason ??
                managedCapabilityDenial(targetEnv?.serverConfig.managedPolicy, "profileSync"));
            const canToggleAlwaysOnForMember = member.isSelf
              ? canSetAlwaysOn
              : alwaysOnPermitted.has(targetEnvId);
            const effectiveAlwaysOn = resolvedAlwaysOn.effectiveAlwaysOn;
            return (
              <View
                key={member.memberId}
                className={index > 0 ? "gap-2.5 border-t border-border-subtle p-4" : "gap-2.5 p-4"}
              >
                <View className="flex-row items-start gap-3">
                  <View className="pt-0.5">
                    <SymbolView
                      name={memberPlatformIcon({ ...member, alwaysOn: effectiveAlwaysOn })}
                      size={20}
                      tintColorClassName="accent-icon"
                    />
                  </View>
                  <View className="min-w-0 flex-1 gap-1">
                    <View className="flex-row flex-wrap items-center gap-2">
                      <Text className="font-oni-medium text-base text-foreground" numberOfLines={1}>
                        {member.label}
                      </Text>
                      {member.isSelf ? (
                        <StatusPill
                          size="compact"
                          label={gt`This machine`}
                          pillClassName="bg-subtle"
                          textClassName="text-foreground-secondary"
                        />
                      ) : null}
                      {effectiveAlwaysOn ? (
                        <StatusPill
                          size="compact"
                          label={gt`Always on`}
                          pillClassName="bg-update"
                          textClassName="text-update-foreground"
                        />
                      ) : null}
                      {member.status === "active" && !member.isSelf ? (
                        (() => {
                          const reachable = isMemberReachable(
                            member,
                            connectedEnvironmentIds,
                            relayEnabled,
                            reachabilityNowMs,
                          );
                          const transport = memberTransportDisplayKind(member, {
                            relayEnabled,
                            connectedToApp: connectedEnvironmentIds.has(member.environmentId),
                            canPipeBetweenPeers: false,
                          });
                          const pillLabel = member.connected
                            ? gt`Online`
                            : transport === "relay"
                              ? gt`Via relay`
                              : reachable
                                ? gt`Recently synced`
                                : gt`Offline`;
                          return (
                            <StatusPill
                              size="compact"
                              label={pillLabel}
                              pillClassName={
                                reachable ? "bg-adaptive-emerald-500-a12-a16" : "bg-subtle"
                              }
                              textClassName={
                                reachable
                                  ? "text-adaptive-emerald-700-300"
                                  : "text-foreground-secondary"
                              }
                            />
                          );
                        })()
                      ) : member.status !== "active" ? (
                        <StatusPill
                          size="compact"
                          label={
                            member.status === "disputed"
                              ? gt`Disputed`
                              : member.status === "removed"
                                ? gt`Removed`
                                : gt`Unendorsed`
                          }
                          pillClassName={member.status === "disputed" ? "bg-danger" : "bg-subtle"}
                          textClassName={
                            member.status === "disputed"
                              ? "text-danger-foreground"
                              : "text-foreground-secondary"
                          }
                        />
                      ) : null}
                    </View>
                    <Text className="text-xs text-foreground-muted">
                      {member.lastSyncedAt !== null ? (
                        <T>
                          Last seen <RelativeTime timestamp={member.lastSyncedAt} />
                        </T>
                      ) : member.isSelf ? (
                        <T>Current host</T>
                      ) : (
                        <T>Never synced directly</T>
                      )}
                      {member.platform !== undefined
                        ? ` · ${member.platform.os}/${member.platform.arch}`
                        : ""}
                    </Text>
                  </View>
                </View>
                {!member.isSelf && member.status === "disputed" && canResolveDispute ? (
                  <View className="flex-row flex-wrap gap-2">
                    <Button
                      label={gt`Keep`}
                      tone="secondary"
                      size="compact"
                      disabled={busyAction !== null}
                      loading={busyAction === `dispute:${member.memberId}:keep`}
                      onPress={() => void handleResolveDispute(member.memberId, "keep")}
                    />
                    <Button
                      label={gt`Remove`}
                      tone="danger"
                      size="compact"
                      disabled={busyAction !== null}
                      loading={busyAction === `dispute:${member.memberId}:remove`}
                      onPress={() => void handleResolveDispute(member.memberId, "remove")}
                    />
                  </View>
                ) : null}
                {member.status === "active" ? (
                  <View className="rounded-xl border border-border-subtle">
                    <SettingsSwitchRow
                      icon="server.rack"
                      label={gt`Always-on hub`}
                      subtitle={
                        targetSyncPolicyDenial ??
                        (resolvedAlwaysOn.memberIdentityMismatch
                          ? gt`This machine's sync membership changed. Refresh and try again.`
                          : !targetConnected
                            ? gt`Connect to ${{ machine: member.label }} in this app or change Always-on hub on that machine.`
                            : !canToggleAlwaysOnForMember
                              ? gt`Your session on ${{ machine: member.label }} does not have permission to update settings.`
                              : gt`Keep enabled on desktops or servers that stay online for relay heartbeats and background OAuth refreshes.`)
                      }
                      value={effectiveAlwaysOn}
                      disabled={
                        !targetConnected ||
                        !canToggleAlwaysOnForMember ||
                        targetSyncPolicyDenial !== undefined ||
                        busyAction !== null
                      }
                      onValueChange={(next) =>
                        void handleToggleAlwaysOn(
                          member,
                          next,
                          resolvedAlwaysOn.authoritativeAlwaysOn,
                        )
                      }
                    />
                    {!member.isSelf ? (
                      <View className="border-t border-border-subtle">
                        <SettingsSwitchRow
                          icon="exclamationmark.shield"
                          label={gt`Auto-apply trusted changes`}
                          subtitle={
                            trustPolicyDeniedReason ??
                            gt`Apply executable updates authored by ${{ machine: member.label }} without prompting.`
                          }
                          value={trustedMemberIds.has(member.memberId)}
                          disabled={
                            !(trustedMemberIds.has(member.memberId)
                              ? canRevokeMemberExecTrust
                              : canGrantMemberExecTrust) ||
                            trustPolicyDeniedReason !== undefined ||
                            busyAction !== null
                          }
                          onValueChange={(next) =>
                            void handleToggleMemberExecTrust(member.memberId, member.label, next)
                          }
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}
                {!member.isSelf && member.status !== "removed" && canRemoveMember ? (
                  <Button
                    label={gt`Remove & revoke`}
                    icon="trash"
                    tone="danger"
                    size="compact"
                    disabled={busyAction !== null}
                    onPress={() =>
                      navigation.navigate("SyncRemoveMemberSheet", {
                        environmentId,
                        targetMemberId: member.memberId,
                      })
                    }
                  />
                ) : null}
              </View>
            );
          })
        )}
      </SettingsSection>

      {fleetDrift.memberCount > 0 ? (
        <SettingsSection
          title={sectionTitle(gt`Fleet alignment & readiness`)}
          footer={
            fleetDrift.isFullyAligned
              ? gt`All machines match the shared profile and enabled providers are ready.`
              : gt`Inspect setting differences and per-machine provider readiness.`
          }
        >
          <View className="gap-2 p-4">
            <View className="flex-row items-center justify-between gap-2">
              <Text className="font-oni-medium text-base text-foreground">
                {fleetDrift.isFullyAligned
                  ? gt`All machines aligned`
                  : gt`${{ count: fleetDrift.divergedKeys.length + fleetDrift.membersWithOverrides.length + fleetDrift.providerReadiness.filter((row) => row.hasMismatch).length }} differences found`}
              </Text>
              <StatusPill
                size="compact"
                label={fleetDrift.isFullyAligned ? gt`Aligned` : gt`Drift`}
                pillClassName={
                  fleetDrift.isFullyAligned ? "bg-adaptive-emerald-500-a12-a16" : "bg-warning"
                }
                textClassName={
                  fleetDrift.isFullyAligned
                    ? "text-adaptive-emerald-700-300"
                    : "text-warning-foreground"
                }
              />
            </View>
            {fleetDrift.divergedKeys.length > 0 ? (
              <Text className="text-sm text-foreground-muted">
                {fleetDrift.divergedKeys
                  .slice(0, 6)
                  .map((item) => item.label)
                  .join(" · ")}
              </Text>
            ) : null}
            {fleetDrift.providerReadiness.map((provider) => (
              <View key={provider.instanceId} className="gap-1 pt-1">
                <Text className="font-oni-medium text-xs text-foreground">
                  {provider.instanceId}
                </Text>
                <View className="flex-row flex-wrap gap-1.5">
                  {provider.members.map((m) => (
                    <StatusPill
                      key={`${provider.instanceId}:${m.memberId}`}
                      size="compact"
                      label={gt`${{ machine: m.label }}: ${{ state: m.availability.replaceAll("_", " ") }}`}
                      pillClassName={
                        m.availability === "ready"
                          ? "bg-adaptive-emerald-500-a12-a16"
                          : m.availability === "disabled"
                            ? "bg-subtle"
                            : "bg-warning"
                      }
                      textClassName={
                        m.availability === "ready"
                          ? "text-adaptive-emerald-700-300"
                          : m.availability === "disabled"
                            ? "text-foreground-secondary"
                            : "text-warning-foreground"
                      }
                    />
                  ))}
                </View>
              </View>
            ))}
          </View>
        </SettingsSection>
      ) : null}

      <SettingsSection
        title={sectionTitle(gt`Offline relay & encrypted backup`)}
        footer={gt`Configure BYO S3 or synced folder relays and export encrypted .oniprofile.enc backups from desktop Settings.`}
      >
        <View className="gap-1.5 p-4">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="font-oni-medium text-base text-foreground">
              {status.relay === null
                ? gt`No offline relay configured`
                : status.relay.kind === "s3"
                  ? gt`S3 encrypted relay`
                  : gt`Synced folder relay`}
            </Text>
            {status.relay !== null ? (
              <StatusPill
                size="compact"
                label={status.relay.enabled ? gt`Enabled` : gt`Paused`}
                pillClassName={
                  status.relay.enabled ? "bg-adaptive-emerald-500-a12-a16" : "bg-subtle"
                }
                textClassName={
                  status.relay.enabled
                    ? "text-adaptive-emerald-700-300"
                    : "text-foreground-secondary"
                }
              />
            ) : null}
          </View>
          {status.relay?.lastSyncedAt != null ? (
            <Text className="text-sm text-foreground-muted">
              <T>
                Last relay sync <RelativeTime timestamp={status.relay.lastSyncedAt} />
              </T>
            </Text>
          ) : null}
          {status.relay?.warning !== undefined ? (
            <Text className="text-sm text-warning-foreground">{status.relay.warning}</Text>
          ) : null}
        </View>
      </SettingsSection>

      <AutoAcceptedSkillUpdatesSection
        environmentId={environmentId}
        machineLabel={environment.label}
        title={sectionTitle(gt`Recent auto-applied changes`)}
        joined={joined}
      />

      {machineOverrides.length > 0 ? (
        <SettingsSection
          title={sectionTitle(gt`Local overrides`)}
          footer={gt`These settings override the shared profile on ${{ machine: environment.label }}. Clear them to remove the separate per-machine profile behavior.`}
        >
          <View className="border-b border-border-subtle px-4 py-3">
            <Button
              label={gt`Remove all local overrides (${{ count: machineOverrides.length }})`}
              tone="secondary"
              size="compact"
              fullWidth
              disabled={!canResetAllOverrides || busyAction !== null}
              loading={busyAction === "reset-all-overrides"}
              onPress={() => void handleResetAllOverrides()}
            />
          </View>
          {machineOverrides.map((override, index) => (
            <View
              key={`${override.ns}:${override.key}`}
              className={
                index > 0
                  ? "flex-row items-center gap-3 border-t border-border-subtle px-4 py-3"
                  : "flex-row items-center gap-3 px-4 py-3"
              }
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text textRole="body" className="text-foreground" numberOfLines={1}>
                  {humanizeMachineOverrideKey(override.ns, override.key)}
                </Text>
                <Text textRole="footnote" className="text-foreground-muted">
                  {override.ns}
                </Text>
              </View>
              <Button
                label={gt`Reset to shared`}
                tone="secondary"
                size="compact"
                disabled={!canResetOverride || busyAction !== null}
                loading={busyAction === `override:${override.ns}:${override.key}`}
                onPress={() => void handleResetOverride(override.ns, override.key)}
              />
            </View>
          ))}
        </SettingsSection>
      ) : null}

      {workflowDefinitions.length > 0 ? (
        <SettingsSection
          title={sectionTitle(gt`Workflow triggers on this machine`)}
          footer={gt`Synced workflows default to triggers off on peers to prevent duplicate automatic runs.`}
        >
          {workflowDefinitions.map((workflow, index) => (
            <WorkflowTriggerRow
              key={workflow.name}
              environmentId={environmentId}
              workflowName={workflow.name}
              divider={index > 0}
            />
          ))}
        </SettingsSection>
      ) : null}

      {activeBindings.length > 0 ? (
        <SettingsSection
          title={sectionTitle(gt`Synced repository bindings`)}
          footer={gt`Bound checkouts inherit shared repository settings, memory, and instructions across machines.`}
        >
          {activeBindings.map((binding, index) => {
            const project = projectsById.get(binding.projectId);
            const title = project?.title ?? String(binding.projectId);
            return (
              <View
                key={binding.projectId}
                className={
                  index > 0
                    ? "flex-row items-center gap-3 border-t border-border-subtle px-4 py-3"
                    : "flex-row items-center gap-3 px-4 py-3"
                }
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text textRole="body" className="text-foreground" numberOfLines={1}>
                    {title}
                  </Text>
                  <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
                    {binding.repoScopeKey ?? ""}
                  </Text>
                </View>
                <Button
                  label={gt`Unlink`}
                  tone="text"
                  size="compact"
                  disabled={!canUnlinkRepo || busyAction !== null}
                  loading={busyAction === `unlink:${binding.projectId}`}
                  onPress={() => handleUnlinkRepo(binding.projectId, title)}
                />
              </View>
            );
          })}
        </SettingsSection>
      ) : null}

      {remoteSchedules.length > 0 ? (
        <SettingsSection
          title={sectionTitle(gt`Schedules on other machines`)}
          footer={gt`Read-only replicas of scheduled tasks owned by other machines in this profile.`}
        >
          {remoteSchedules.map((schedule, index) => (
            <View
              key={`${schedule.ownerMemberId}:${schedule.taskId}`}
              className={
                index > 0 ? "gap-1 border-t border-border-subtle px-4 py-3" : "gap-1 px-4 py-3"
              }
            >
              <View className="flex-row items-center justify-between gap-2">
                <Text textRole="body" className="min-w-0 flex-1 text-foreground" numberOfLines={1}>
                  {schedule.title}
                </Text>
                <StatusPill
                  size="compact"
                  label={schedule.enabled ? gt`Active` : gt`Paused`}
                  pillClassName={schedule.enabled ? "bg-adaptive-emerald-500-a12-a16" : "bg-subtle"}
                  textClassName={
                    schedule.enabled ? "text-adaptive-emerald-700-300" : "text-foreground-secondary"
                  }
                />
              </View>
              <Text textRole="footnote" className="text-foreground-muted">
                {gt`Runs on ${{ owner: schedule.ownerLabel ?? schedule.ownerMemberId }}`}
                {schedule.nextRunAt !== null ? " · " : ""}
                {schedule.nextRunAt !== null ? (
                  <T>
                    Next <RelativeTime timestamp={schedule.nextRunAt} />
                  </T>
                ) : null}
              </Text>
            </View>
          ))}
        </SettingsSection>
      ) : null}

      <SettingsSection title={sectionTitle(gt`Leave profile`)}>
        <ListActionRow
          icon="xmark.circle"
          label={gt`Leave "${{ profile: status.profileName ?? gt`Sync profile` }}"`}
          description={gt`Keep current settings locally on ${{ machine: environment.label }} as a standalone environment.`}
          tone="danger"
          disabled={!canLeave || busyAction !== null}
          loading={busyAction === "leave"}
          onPress={handleLeaveProfile}
        />
      </SettingsSection>
    </View>
  );
}

type EnvironmentTargetProjectId = NonNullable<ReturnType<typeof useProjects>[number]["id"]>;

function WorkflowTriggerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly workflowName: string;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, workflowName } = props;
  const controlQuery = useEnvironmentQuery(
    profileSyncEnvironment.workflowControlState({
      environmentId,
      input: { workflowName },
    }),
  );
  const canToggle = useAtomValue(
    profileSyncEnvironment.setWorkflowTriggersEnabled.permissionAtom(environmentId),
  );
  const setTriggersEnabled = useAtomCommand(profileSyncEnvironment.setWorkflowTriggersEnabled, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);

  const triggersEnabled = controlQuery.data?.triggersEnabled ?? false;
  const draining = controlQuery.data?.draining === true;
  const syncOwned = controlQuery.data?.syncOwned === true;

  const toggle = async (enabled: boolean) => {
    if (!canToggle || saving) return;
    setSaving(true);
    const result = await setTriggersEnabled({
      environmentId,
      input: { workflowName, enabled },
    });
    setSaving(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not update workflow triggers`,
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`An error occurred.`,
      );
    }
  };

  return (
    <View {...(props.divider ? { className: "border-t border-border-subtle" } : {})}>
      <ListToggleRow
        icon="flowchart"
        label={workflowName}
        description={
          draining
            ? gt`Draining active runs before removal.`
            : syncOwned
              ? gt`Synced workflow · local automatic triggers`
              : gt`Local automatic triggers`
        }
        value={triggersEnabled}
        disabled={!canToggle || saving || draining || controlQuery.data === null}
        onValueChange={(enabled) => void toggle(enabled)}
      />
    </View>
  );
}
