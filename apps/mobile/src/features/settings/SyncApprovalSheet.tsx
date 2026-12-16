import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { environmentIdsKey } from "@onicode/client-runtime/state/environment-atom-list";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  requiredScopesForProfileSyncApproval,
  type EnvironmentId,
  type ProfileSyncPendingApproval,
} from "@onicode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { StatusPill } from "../../components/StatusPill";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironments } from "../../state/environments";
import {
  profileSyncApprovePermissionsAtom,
  profileSyncEnvironment,
  profileSyncPendingApprovalsListAtom,
  profileSyncStatusesAtom,
} from "../../state/profileSync";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  buildApprovalFanOutPlan,
  canOfferSkillAutoAccept,
  matchingApprovalPeers,
  profileSyncNamespaceIcon,
  profileSyncNamespaceLabel,
} from "./profileSync.logic";

export type SyncApprovalSheetParams = {
  readonly environmentId: EnvironmentId;
  readonly ns: string;
  readonly key: string;
  readonly execHash?: string;
};

export function SyncApprovalSheet({ route }: StaticScreenProps<SyncApprovalSheetParams>) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const { environmentId, ns, key, execHash } = route.params;
  const { environments } = useEnvironments();
  const primaryEnvironment =
    environments.find((entry) => entry.environmentId === environmentId) ?? null;
  const primaryLabel = primaryEnvironment?.label ?? gt`This machine`;

  const statusQuery = useEnvironmentQuery(
    profileSyncEnvironment.status({ environmentId, input: {} }),
  );
  const approvalsQuery = useEnvironmentQuery(
    profileSyncEnvironment.pendingApprovals({ environmentId, input: {} }),
  );
  const approval: ProfileSyncPendingApproval | null =
    approvalsQuery.data?.approvals.find(
      (entry) =>
        entry.ns === ns &&
        entry.key === key &&
        (execHash === undefined || entry.execHash === execHash),
    ) ?? null;

  const approvalTarget = { ns, key };
  const requiredScopes = requiredScopesForProfileSyncApproval(ns, key);
  const capableEnvironments = environments.filter(
    (entry) => entry.connection.phase === "connected" && entry.serverConfig != null,
  );
  const capableIds = capableEnvironments.map((entry) => entry.environmentId);
  const capableKey = environmentIdsKey(capableIds);
  const peerStatuses = useAtomValue(profileSyncStatusesAtom(capableKey));
  const peerApprovals = useAtomValue(profileSyncPendingApprovalsListAtom(capableKey));
  const peerApprovePermissions = useAtomValue(
    profileSyncApprovePermissionsAtom(capableKey, approvalTarget),
  );

  const canApprovePrimary = useAtomValue(
    profileSyncEnvironment.approve.permissionAtom(environmentId, approvalTarget),
  );
  const canReject = useAtomValue(
    profileSyncEnvironment.rejectApproval.permissionAtom(environmentId, approvalTarget),
  );
  const canTrustSkill = useAtomValue(
    profileSyncEnvironment.trustSkillOrigin.permissionAtom(environmentId),
  );
  const canRollbackSkill = useAtomValue(
    profileSyncEnvironment.rollbackSkill.permissionAtom(environmentId),
  );

  const approveCmd = useAtomCommand(profileSyncEnvironment.approve, { reportFailure: false });
  const rejectCmd = useAtomCommand(profileSyncEnvironment.rejectApproval, {
    reportFailure: false,
  });
  const trustSkillCmd = useAtomCommand(profileSyncEnvironment.trustSkillOrigin, {
    reportFailure: false,
  });
  const rollbackSkillCmd = useAtomCommand(profileSyncEnvironment.rollbackSkill, {
    reportFailure: false,
  });

  // Peers start unchecked so exec-bearing changes are opted into explicitly per machine.
  const [selectedPeersState, setSelectedPeersState] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );
  const [autoAcceptUpdates, setAutoAcceptUpdates] = useState(false);
  const [busyAction, setBusyAction] = useState<"approve" | "reject" | "rollback" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const primaryProfileId =
    statusQuery.data?.profileId ?? primaryEnvironment?.serverConfig?.profileId ?? null;

  const eligiblePeers =
    approval === null
      ? []
      : matchingApprovalPeers({
          primaryEnvironmentId: environmentId,
          primaryProfileId,
          approval,
          peers: capableEnvironments.map((peer, index) => {
            const statusResult = peerStatuses[index];
            const approvalsResult = peerApprovals[index];
            return {
              environmentId: peer.environmentId,
              label: peer.label,
              profileId:
                statusResult !== undefined && AsyncResult.isSuccess(statusResult)
                  ? statusResult.value.profileId
                  : (peer.serverConfig?.profileId ?? null),
              connected: peer.connection.phase === "connected",
              canApprove: peerApprovePermissions[index] === true,
              pendingApprovals:
                approvalsResult !== undefined && AsyncResult.isSuccess(approvalsResult)
                  ? approvalsResult.value.approvals
                  : [],
            };
          }),
        });

  const showSkillAutoAccept = approval !== null && canOfferSkillAutoAccept(approval);
  const showSkillRollback = approval !== null && approval.ns === "skill" && approval.isUpdate;

  const selectedPeerIds = new Set(
    eligiblePeers
      .map((peer) => peer.environmentId)
      .filter((peerId) => selectedPeersState.has(peerId)),
  );

  const togglePeer = (peerId: EnvironmentId, enabled: boolean) => {
    setSelectedPeersState((current) => {
      const next = new Set(current);
      if (enabled) next.add(peerId);
      else next.delete(peerId);
      return next;
    });
  };

  const handleApprove = async () => {
    if (approval === null || busyAction !== null || !canApprovePrimary) return;
    setBusyAction("approve");
    setError(null);
    const plan = buildApprovalFanOutPlan({
      primaryEnvironmentId: environmentId,
      primaryLabel,
      approval,
      eligiblePeers,
      selectedPeerIds,
    });
    const failures: string[] = [];
    for (const target of plan) {
      const result = await approveCmd({
        environmentId: target.environmentId,
        input: target.input,
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        const detail =
          cause instanceof Error
            ? (errorDisplayMessage(cause, messages) ?? cause.message)
            : gt`Could not approve.`;
        failures.push(`${target.label}: ${detail}`);
      }
    }
    if (failures.length === 0 && showSkillAutoAccept && autoAcceptUpdates && canTrustSkill) {
      const trustResult = await trustSkillCmd({
        environmentId,
        input: {
          skillSlug: approval.key,
          originMemberId: approval.originMemberId,
          enabled: true,
        },
      });
      if (trustResult._tag === "Failure" && !isAtomCommandInterrupted(trustResult)) {
        const cause = squashAtomCommandFailure(trustResult);
        failures.push(
          cause instanceof Error
            ? (errorDisplayMessage(cause, messages) ?? cause.message)
            : gt`Approved, but could not enable automatic updates from this machine.`,
        );
      }
    }
    setBusyAction(null);
    if (failures.length > 0) {
      setError(failures.join("\n"));
      return;
    }
    navigation.goBack();
  };

  const handleReject = () => {
    if (approval === null || busyAction !== null || !canReject) return;
    const totalMachines = selectedPeerIds.size + 1;
    Dialog.confirm({
      title: gt`Reject synced item?`,
      message:
        totalMachines > 1
          ? gt`${{ key: approval.key }} will stay disabled on ${{ count: totalMachines }} machines until a newer version arrives.`
          : gt`${{ key: approval.key }} will stay disabled on ${{ machine: primaryLabel }} until a newer version arrives.`,
      confirmText: gt`Reject`,
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setBusyAction("reject");
          setError(null);
          const targetIds = Array.from(new Set<EnvironmentId>([environmentId, ...selectedPeerIds]));
          const failures: Array<string> = [];
          for (const targetEnvId of targetIds) {
            const result = await rejectCmd({
              environmentId: targetEnvId,
              input: { ns: approval.ns, key: approval.key, execHash: approval.execHash },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const cause = squashAtomCommandFailure(result);
              failures.push(
                cause instanceof Error
                  ? (errorDisplayMessage(cause, messages) ?? cause.message)
                  : gt`Could not reject synced item.`,
              );
            }
          }
          setBusyAction(null);
          if (failures.length === 0) {
            navigation.goBack();
            return;
          }
          setError(failures.join("\n"));
        })();
      },
    });
  };

  const handleRollback = () => {
    if (approval === null || busyAction !== null || !canRollbackSkill) return;
    Dialog.confirm({
      title: gt`Roll back ${{ skill: approval.key }}?`,
      message: gt`Restores the previous approved version of this skill on ${{ machine: primaryLabel }}.`,
      confirmText: gt`Roll back`,
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setBusyAction("rollback");
          setError(null);
          const result = await rollbackSkillCmd({
            environmentId,
            input: { skillSlug: approval.key },
          });
          setBusyAction(null);
          if (result._tag === "Success") {
            navigation.goBack();
            return;
          }
          if (!isAtomCommandInterrupted(result)) {
            const cause = squashAtomCommandFailure(result);
            setError(
              cause instanceof Error
                ? (errorDisplayMessage(cause, messages) ?? cause.message)
                : gt`Could not roll back skill.`,
            );
          }
        })();
      },
    });
  };

  const selectedCount = eligiblePeers.filter((peer) =>
    selectedPeerIds.has(peer.environmentId),
  ).length;
  const approveLabel =
    selectedCount > 0
      ? gt`Approve on ${{ count: selectedCount + 1 }} machines`
      : gt`Approve on ${{ machine: primaryLabel }}`;

  return (
    <FitSheet
      header={
        <SheetHeader
          title={gt`Review synced item`}
          subtitle={primaryLabel}
          dismissDisabled={busyAction !== null}
          onClose={() => navigation.goBack()}
        />
      }
      {...(approval !== null
        ? {
            footer: (
              <View className="gap-2.5">
                <Button
                  label={approveLabel}
                  icon="checkmark.circle"
                  tone="primary"
                  fullWidth
                  disabled={!canApprovePrimary || busyAction !== null}
                  loading={busyAction === "approve"}
                  onPress={() => void handleApprove()}
                />
                <View className="flex-row gap-2.5">
                  {showSkillRollback ? (
                    <View className="flex-1">
                      <Button
                        label={gt`Roll back`}
                        icon="arrow.uturn.backward"
                        tone="secondary"
                        fullWidth
                        disabled={!canRollbackSkill || busyAction !== null}
                        loading={busyAction === "rollback"}
                        onPress={handleRollback}
                      />
                    </View>
                  ) : null}
                  <View className="flex-1">
                    <Button
                      label={gt`Reject`}
                      tone="danger"
                      fullWidth
                      disabled={!canReject || busyAction !== null}
                      loading={busyAction === "reject"}
                      onPress={handleReject}
                    />
                  </View>
                </View>
              </View>
            ),
          }
        : {})}
    >
      {approval === null ? (
        <View className="gap-3 py-4">
          {error !== null ? (
            <View className="rounded-xl bg-danger-subtle p-3">
              <Text className="text-xs text-danger">{error}</Text>
            </View>
          ) : null}
          <Text className="text-base text-foreground-muted">
            {approvalsQuery.isPending
              ? gt`Loading approval details…`
              : gt`This item is no longer waiting for approval on ${{ machine: primaryLabel }}.`}
          </Text>
        </View>
      ) : (
        <>
          <View className="gap-2.5 rounded-2xl bg-grouped-card p-4">
            <View className="flex-row flex-wrap items-center gap-2">
              <View className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1">
                <SymbolView
                  name={profileSyncNamespaceIcon(approval.ns)}
                  size={13}
                  tintColorClassName="accent-icon"
                />
                <Text className="font-oni-medium text-xs text-foreground">
                  {profileSyncNamespaceLabel(approval.ns, messages)}
                </Text>
              </View>
              <StatusPill
                size="compact"
                label={approval.isUpdate ? gt`Update` : gt`New`}
                pillClassName={approval.isUpdate ? "bg-update" : "bg-warning"}
                textClassName={
                  approval.isUpdate ? "text-update-foreground" : "text-warning-foreground"
                }
              />
            </View>
            <Text selectable className="font-oni-semibold text-lg text-foreground">
              {approval.key}
            </Text>
            <Text className="text-sm text-foreground-muted">
              <T>
                From <Var>{approval.originLabel}</Var> ·{" "}
                <RelativeTime timestamp={approval.updatedAt} />
              </T>
            </Text>
            {approval.summary.trim().length > 0 ? (
              <Text selectable className="text-sm leading-5 text-foreground">
                {approval.summary}
              </Text>
            ) : null}
            {approval.detail !== undefined && approval.detail.trim().length > 0 ? (
              <Text selectable className="font-mono text-xs leading-5 text-foreground-muted">
                {approval.detail}
              </Text>
            ) : null}
          </View>

          {!canApprovePrimary ? (
            <Text className="px-1 text-sm text-warning-foreground">
              {gt`This connection lacks the required permission (${{ scopes: requiredScopes.join(", ") }}) to approve this item on ${{ machine: primaryLabel }}.`}
            </Text>
          ) : null}

          {approval.warnings.length > 0 ? (
            <ListSection title={gt`Warnings`}>
              {[...new Set(approval.warnings)].map((warning, index) => (
                <View
                  key={warning}
                  className={
                    index > 0
                      ? "flex-row items-start gap-2.5 border-t border-border-subtle px-4 py-3"
                      : "flex-row items-start gap-2.5 px-4 py-3"
                  }
                >
                  <View className="pt-0.5">
                    <SymbolView
                      name="exclamationmark.triangle"
                      size={16}
                      tintColorClassName="accent-warning-foreground"
                    />
                  </View>
                  <Text selectable className="min-w-0 flex-1 text-sm text-warning-foreground">
                    {warning}
                  </Text>
                </View>
              ))}
            </ListSection>
          ) : null}

          {approval.targetUrls.length > 0 ? (
            <ListSection title={gt`Target URLs`}>
              {approval.targetUrls.map((url, index) => (
                <View
                  key={url}
                  className={index > 0 ? "border-t border-border-subtle px-4 py-3" : "px-4 py-3"}
                >
                  <Text selectable className="font-mono text-xs text-foreground">
                    {url}
                  </Text>
                </View>
              ))}
            </ListSection>
          ) : null}

          {approval.secretNames.length > 0 ? (
            <ListSection title={gt`Referenced secrets`}>
              {approval.secretNames.map((secretName, index) => (
                <View
                  key={secretName}
                  className={
                    index > 0
                      ? "flex-row items-center gap-2 border-t border-border-subtle px-4 py-3"
                      : "flex-row items-center gap-2 px-4 py-3"
                  }
                >
                  <SymbolView
                    name={{ ios: "lock", android: "lock" }}
                    size={15}
                    tintColorClassName="accent-icon"
                  />
                  <Text selectable className="min-w-0 flex-1 font-mono text-xs text-foreground">
                    {secretName}
                  </Text>
                </View>
              ))}
            </ListSection>
          ) : null}

          {eligiblePeers.length > 0 ? (
            <ListSection
              title={gt`Also enable on`}
              footer={gt`Each selected machine receives its own local approval for this exact version.`}
            >
              {eligiblePeers.map((peer, index) => (
                <View
                  key={peer.environmentId}
                  {...(index > 0 ? { className: "border-t border-border-subtle" } : {})}
                >
                  <ListToggleRow
                    icon="desktopcomputer"
                    label={peer.label}
                    value={selectedPeerIds.has(peer.environmentId)}
                    disabled={busyAction !== null}
                    onValueChange={(enabled) => togglePeer(peer.environmentId, enabled)}
                  />
                </View>
              ))}
            </ListSection>
          ) : null}

          {showSkillAutoAccept ? (
            <ListSection
              title={gt`Automatic skill updates`}
              footer={gt`Allow any process writing to the skills folder on ${{ origin: approval.originLabel }} to automatically update agent instructions and scripts on ${{ machine: primaryLabel }}. You can revoke or roll back at any time.`}
            >
              <ListToggleRow
                icon="arrow.triangle.2.circlepath"
                label={gt`Auto-accept future updates from ${{ origin: approval.originLabel }}`}
                value={autoAcceptUpdates}
                disabled={!canTrustSkill || busyAction !== null}
                onValueChange={setAutoAcceptUpdates}
              />
            </ListSection>
          ) : null}

          {error !== null ? (
            <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
              {error}
            </Text>
          ) : null}
        </>
      )}
    </FitSheet>
  );
}
