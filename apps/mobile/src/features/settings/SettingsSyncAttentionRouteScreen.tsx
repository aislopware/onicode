import { useAtomValue } from "@effect/atom-react";
import { describeSyncKey } from "@onicode/client-runtime/state/profileSyncHealth";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  ProfileMemberId,
  type EnvironmentId,
  type ProfileSyncAttentionItem,
  type ProfileSyncMemberSummary,
  type ProfileSyncPendingApproval,
  type ServerProvider,
} from "@onicode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { StatusPill } from "../../components/StatusPill";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { environmentPresentations } from "../../state/presentation";
import { profileSyncEnvironment } from "../../state/profileSync";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { hourCycleOption } from "../threads/messageTimestamp";
import { useSystem24HourClock } from "../threads/useMessageTimeFormatter";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { profileSyncNamespaceIcon, profileSyncNamespaceLabel } from "./profileSync.logic";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

export type SettingsSyncAttentionRouteParams = {
  readonly environmentId?: EnvironmentId;
};

export function SettingsSyncAttentionRouteScreen({
  route,
}: StaticScreenProps<SettingsSyncAttentionRouteParams | undefined>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const filter = useSettingsEnvironmentFilter();
  const pinnedId = route.params?.environmentId;
  const targets =
    pinnedId !== undefined
      ? filter.availableTargets.filter((target) => target.environmentId === pinnedId)
      : filter.selectedTargets;

  return (
    <SettingsScreen
      title={gt`Needs attention`}
      {...(pinnedId === undefined ? { menus: [environmentMenu] } : {})}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {targets.length === 0 ? (
          <EmptyState
            variant="plain"
            title={gt`No synced machines selected`}
            detail={gt`Connect an environment with Profile Sync to review pending approvals and alerts.`}
          />
        ) : (
          targets.map((environment) => (
            <EnvironmentAttentionBlock
              key={environment.environmentId}
              environment={environment}
              showMachineHeading={targets.length > 1 || pinnedId !== undefined}
            />
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function EnvironmentAttentionBlock(props: {
  readonly environment: SettingsTarget;
  readonly showMachineHeading: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const locale = useFormattingLocale();
  const is24Hour = useSystem24HourClock();
  const { environment } = props;
  const { environmentId } = environment;

  const statusQuery = useEnvironmentQuery(
    profileSyncEnvironment.status({ environmentId, input: {} }),
  );
  const joined = statusQuery.data?.profileId != null;
  const approvalsQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.pendingApprovals({ environmentId, input: {} }) : null,
  );
  const attentionQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.attention({ environmentId, input: {} }) : null,
  );
  const membersQuery = useEnvironmentQuery(
    joined ? profileSyncEnvironment.members({ environmentId, input: {} }) : null,
  );

  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const canStartProviderAuth = useAtomValue(
    serverEnvironment.startProviderAuth.permissionAtom(environmentId),
  );
  const canDiscardFuture = useAtomValue(
    profileSyncEnvironment.discardFutureEntry.permissionAtom(environmentId),
  );
  const canResolveDispute = useAtomValue(
    profileSyncEnvironment.resolveDispute.permissionAtom(environmentId),
  );
  const canClearWorkflowQuarantine = useAtomValue(
    profileSyncEnvironment.clearWorkflowTriggerQuarantine.permissionAtom(environmentId),
  );

  const startProviderAuth = useAtomCommand(serverEnvironment.startProviderAuth, {
    reportFailure: false,
  });
  const discardFutureEntry = useAtomCommand(profileSyncEnvironment.discardFutureEntry, {
    reportFailure: false,
  });
  const resolveDispute = useAtomCommand(profileSyncEnvironment.resolveDispute, {
    reportFailure: false,
  });
  const clearWorkflowQuarantine = useAtomCommand(
    profileSyncEnvironment.clearWorkflowTriggerQuarantine,
    { reportFailure: false },
  );

  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const approvals: ReadonlyArray<ProfileSyncPendingApproval> = approvalsQuery.data?.approvals ?? [];
  const rawAttention: ReadonlyArray<ProfileSyncAttentionItem> = attentionQuery.data?.items ?? [];
  const members: ReadonlyArray<ProfileSyncMemberSummary> = membersQuery.data?.members ?? [];

  const nonApprovalAttention = rawAttention.filter((item) => item.kind !== "approval");
  const futureClockItems = nonApprovalAttention.filter((item) => item.kind === "future_clock");
  const disputeItems = nonApprovalAttention.filter(
    (item) => item.kind === "mutual_removal" || item.kind === "duplicate_replica",
  );
  const secretAlerts = nonApprovalAttention.filter(
    (item) => item.kind === "secret_provider_locked" || item.kind === "local_secret_missing",
  );
  const otherAlerts = nonApprovalAttention.filter(
    (item) =>
      item.kind !== "future_clock" &&
      item.kind !== "mutual_removal" &&
      item.kind !== "duplicate_replica" &&
      item.kind !== "secret_provider_locked" &&
      item.kind !== "local_secret_missing" &&
      item.kind !== "provider_sign_in",
  );

  const providers = providersByEnvironment.get(environmentId) ?? [];
  const providersNeedingSignIn: ReadonlyArray<ServerProvider> = joined
    ? providers.filter(
        (provider) =>
          provider.enabled &&
          provider.installed &&
          provider.setup?.canAuthenticate === true &&
          provider.auth.status !== "authenticated",
      )
    : [];

  const offersSecretBroker =
    environment.serverConfig?.environment.capabilities.secretBroker === true;

  const heading = (title: string) =>
    props.showMachineHeading ? `${environment.label} · ${title}` : title;

  const formatActivationTime = (iso: string) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...hourCycleOption(is24Hour),
    });
  };

  const handleDiscardFuture = (item: ProfileSyncAttentionItem) => {
    if (!canDiscardFuture || busyId !== null) return;
    Dialog.confirm({
      title: gt`Discard held entry?`,
      message: gt`Discards the future-dated synced change for ${{ item: `${item.ns}/${item.key}` }} on ${{ machine: environment.label }}.`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setBusyId(item.id);
          setActionError(null);
          const result = await discardFutureEntry({
            environmentId,
            input: { ns: item.ns, key: item.key },
          });
          setBusyId(null);
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            const cause = squashAtomCommandFailure(result);
            setActionError(
              cause instanceof Error
                ? (errorDisplayMessage(cause, messages) ?? cause.message)
                : gt`Could not discard future entry.`,
            );
          }
        })();
      },
    });
  };

  const handleResolveDispute = async (
    itemId: string,
    targetMemberId: ProfileMemberId,
    decision: "keep" | "remove",
  ) => {
    if (!canResolveDispute || busyId !== null) return;
    setBusyId(`${itemId}:${decision}`);
    setActionError(null);
    const result = await resolveDispute({
      environmentId,
      input: { targetMemberId, decision },
    });
    setBusyId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setActionError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not resolve dispute.`,
      );
    }
  };

  const handleProviderSignIn = async (provider: ServerProvider) => {
    if (busyId !== null) return;
    if (canStartProviderAuth) {
      setBusyId(`provider:${provider.instanceId}`);
      setActionError(null);
      await startProviderAuth({
        environmentId,
        input: { instanceId: provider.instanceId },
      });
      setBusyId(null);
    }
    navigation.navigate("SettingsProviderAccounts", {
      environmentId,
      instanceId: provider.instanceId,
    });
  };

  const totalItems =
    approvals.length +
    providersNeedingSignIn.length +
    futureClockItems.length +
    disputeItems.length +
    secretAlerts.length +
    otherAlerts.length;

  const [busyBatch, setBusyBatch] = useState<"approve" | "reject" | null>(null);
  const approveBatchCmd = useAtomCommand(profileSyncEnvironment.approveBatch, {
    reportFailure: false,
  });
  const rejectBatchCmd = useAtomCommand(profileSyncEnvironment.rejectBatch, {
    reportFailure: false,
  });
  const batchApprovalItems = approvals.map((item) => ({
    ns: item.ns,
    key: item.key,
    execHash: item.execHash,
  }));
  const canApproveBatch = useAtomValue(
    profileSyncEnvironment.approveBatch.permissionAtom(environmentId, {
      items: batchApprovalItems,
    }),
  );
  const canRejectBatch = useAtomValue(
    profileSyncEnvironment.rejectBatch.permissionAtom(environmentId, {
      items: batchApprovalItems,
    }),
  );

  if (statusQuery.data !== null && !joined) {
    return (
      <SettingsSection {...(props.showMachineHeading ? { title: environment.label } : {})}>
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>Not joined to a sync profile yet.</T>
        </Text>
      </SettingsSection>
    );
  }

  const executeBatchApprovals = async (action: "approve" | "reject") => {
    if (approvals.length === 0 || busyBatch !== null) return;
    setBusyBatch(action);
    setActionError(null);
    const result =
      action === "approve"
        ? await approveBatchCmd({ environmentId, input: { items: batchApprovalItems } })
        : await rejectBatchCmd({ environmentId, input: { items: batchApprovalItems } });
    setBusyBatch(null);
    if (result._tag === "Success") {
      if (result.value.failedCount > 0) {
        setActionError(
          action === "approve"
            ? gt`Approved ${{ ok: "approvedCount" in result.value ? result.value.approvedCount : 0 }}, ${{ failed: result.value.failedCount }} failed.`
            : gt`Rejected ${{ ok: "rejectedCount" in result.value ? result.value.rejectedCount : 0 }}, ${{ failed: result.value.failedCount }} failed.`,
        );
      }
      return;
    }
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setActionError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not complete batch action.`,
      );
    }
  };

  const handleBatchApprovals = (action: "approve" | "reject") => {
    if (approvals.length === 0 || busyBatch !== null) return;
    if (action === "approve") {
      Dialog.confirm({
        title: gt`Approve all pending executable changes?`,
        message: gt`Approves ${{ count: approvals.length }} pending executable change(s) on ${{ machine: environment.label }}.`,
        confirmText: gt`Approve all`,
        onConfirm: () => void executeBatchApprovals("approve"),
      });
      return;
    }
    void executeBatchApprovals("reject");
  };

  if (
    statusQuery.data !== null &&
    !approvalsQuery.isPending &&
    !attentionQuery.isPending &&
    totalItems === 0
  ) {
    return (
      <View className="gap-5">
        <SettingsSection {...(props.showMachineHeading ? { title: environment.label } : {})}>
          <View className="flex-row items-center gap-3 px-4 py-3">
            <SymbolView
              name="checkmark.circle"
              size={20}
              tintColorClassName="accent-adaptive-emerald-700-300"
            />
            <Text className="min-w-0 flex-1 text-base text-foreground">
              <T>Everything is up to date.</T>
            </Text>
          </View>
        </SettingsSection>
        <AutoAcceptedSkillUpdatesSection
          environmentId={environmentId}
          machineLabel={environment.label}
          title={heading(gt`Recent auto-applied changes`)}
          joined={joined}
        />
      </View>
    );
  }

  return (
    <View className="gap-5">
      {actionError !== null ? (
        <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {actionError}
        </Text>
      ) : null}

      {approvals.length > 0 ? (
        <SettingsSection
          title={heading(gt`Pending approvals`)}
          footer={gt`Synced executable items stay disabled on this machine until you review and approve them.`}
        >
          {approvals.length > 1 ? (
            <View className="flex-row flex-wrap gap-2 border-b border-border-subtle px-4 py-3">
              <Button
                label={gt`Approve all (${{ count: approvals.length }})`}
                tone="primary"
                size="compact"
                disabled={!canApproveBatch || busyBatch !== null}
                loading={busyBatch === "approve"}
                onPress={() => handleBatchApprovals("approve")}
              />
              <Button
                label={gt`Reject all`}
                tone="secondary"
                size="compact"
                disabled={!canRejectBatch || busyBatch !== null}
                loading={busyBatch === "reject"}
                onPress={() => handleBatchApprovals("reject")}
              />
            </View>
          ) : null}
          {approvals.map((approval, index) => (
            <View
              key={`${approval.ns}:${approval.key}:${approval.execHash}`}
              {...(index > 0 ? { className: "border-t border-border-subtle" } : {})}
            >
              <ListRow
                icon={profileSyncNamespaceIcon(approval.ns)}
                label={approval.key}
                description={
                  approval.summary.trim().length > 0
                    ? approval.summary
                    : gt`From ${{ origin: approval.originLabel }}`
                }
                detail={profileSyncNamespaceLabel(approval.ns, messages)}
                meta={
                  <View className="flex-row flex-wrap items-center gap-2 pt-0.5">
                    <Text textRole="caption" className="text-foreground-muted">
                      {gt`From ${{ origin: approval.originLabel }}`}
                    </Text>
                    <StatusPill
                      size="compact"
                      label={approval.isUpdate ? gt`Update` : gt`New`}
                      pillClassName={approval.isUpdate ? "bg-update" : "bg-warning"}
                      textClassName={
                        approval.isUpdate ? "text-update-foreground" : "text-warning-foreground"
                      }
                    />
                    {approval.warnings.length > 0 ? (
                      <StatusPill
                        size="compact"
                        label={gt`${{ count: approval.warnings.length }} warning`}
                        pillClassName="bg-danger"
                        textClassName="text-danger-foreground"
                      />
                    ) : null}
                  </View>
                }
                onPress={() =>
                  navigation.navigate("SyncApprovalSheet", {
                    environmentId,
                    ns: approval.ns,
                    key: approval.key,
                    execHash: approval.execHash,
                  })
                }
              />
            </View>
          ))}
        </SettingsSection>
      ) : null}

      {providersNeedingSignIn.length > 0 ? (
        <SettingsSection
          title={heading(gt`Provider sign-in`)}
          footer={gt`Sign in on this machine so synced provider setups can run threads here.`}
        >
          {providersNeedingSignIn.map((provider, index) => {
            const name = provider.displayName ?? provider.driver;
            const signingIn = busyId === `provider:${provider.instanceId}`;
            return (
              <View
                key={provider.instanceId}
                className={
                  index > 0
                    ? "flex-row items-center gap-3 border-t border-border-subtle px-4 py-3"
                    : "flex-row items-center gap-3 px-4 py-3"
                }
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text textRole="body" className="text-foreground" numberOfLines={1}>
                    {name}
                  </Text>
                  <Text textRole="footnote" className="text-foreground-muted">
                    {gt`Not signed in on ${{ machine: environment.label }}`}
                  </Text>
                </View>
                <Button
                  label={gt`Sign in`}
                  tone="primary"
                  size="compact"
                  disabled={busyId !== null}
                  loading={signingIn}
                  onPress={() => void handleProviderSignIn(provider)}
                />
              </View>
            );
          })}
        </SettingsSection>
      ) : null}

      {secretAlerts.length > 0 ? (
        <SettingsSection title={heading(gt`Secrets`)}>
          {secretAlerts.map((item, index) => (
            <View
              key={item.id}
              className={
                index > 0 ? "gap-1 border-t border-border-subtle px-4 py-3" : "gap-1 px-4 py-3"
              }
            >
              <Text textRole="body" className="font-oni-medium text-foreground">
                {item.title}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {item.detail}
              </Text>
            </View>
          ))}
          {offersSecretBroker ? (
            <View className="border-t border-border-subtle">
              <ListActionRow
                icon={{ ios: "lock", android: "lock" }}
                label={gt`Open Secrets`}
                description={gt`Inspect Bitwarden broker and secret status on ${{ machine: environment.label }}.`}
                onPress={() => navigation.navigate("SettingsSecretProviders", { environmentId })}
              />
            </View>
          ) : null}
        </SettingsSection>
      ) : null}

      {disputeItems.length > 0 ? (
        <SettingsSection
          title={heading(gt`Membership & replica alerts`)}
          footer={gt`Disputes are resolved locally on each machine until the fleet agrees.`}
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
                      ? gt`Removal dispute`
                      : gt`Possible duplicate replica`}
                  </Text>
                </View>
                <Text className="text-sm text-foreground-muted">{item.detail}</Text>
                {item.kind === "mutual_removal" && targetMemberId !== null ? (
                  <View className="flex-row flex-wrap gap-2">
                    <Button
                      label={gt`Keep machine`}
                      tone="secondary"
                      size="compact"
                      disabled={!canResolveDispute || busyId !== null}
                      loading={busyId === `${item.id}:keep`}
                      onPress={() => void handleResolveDispute(item.id, targetMemberId, "keep")}
                    />
                    <Button
                      label={gt`Remove machine`}
                      tone="danger"
                      size="compact"
                      disabled={!canResolveDispute || busyId !== null}
                      loading={busyId === `${item.id}:remove`}
                      onPress={() => void handleResolveDispute(item.id, targetMemberId, "remove")}
                    />
                  </View>
                ) : (
                  <Button
                    label={gt`Inspect in Synced machines`}
                    tone="secondary"
                    size="compact"
                    onPress={() => navigation.navigate("SettingsSyncedMachines")}
                  />
                )}
              </View>
            );
          })}
        </SettingsSection>
      ) : null}

      {futureClockItems.length > 0 ? (
        <SettingsSection
          title={heading(gt`Held for future clock`)}
          footer={gt`Entries stamped more than 5 minutes ahead of this machine's clock wait until their timestamp arrives unless discarded.`}
        >
          {futureClockItems.map((item, index) => (
            <View
              key={item.id}
              className={index > 0 ? "gap-2.5 border-t border-border-subtle p-4" : "gap-2.5 p-4"}
            >
              <Text className="font-oni-medium text-base text-foreground">{item.title}</Text>
              <Text className="text-sm text-foreground-muted">{item.detail}</Text>
              {item.activatesAt !== undefined ? (
                <Text className="text-xs text-warning-foreground">
                  <T>
                    Activates at <Var>{formatActivationTime(item.activatesAt)}</Var> (
                    <RelativeTime timestamp={item.activatesAt} />)
                  </T>
                </Text>
              ) : null}
              <Button
                label={gt`Discard`}
                tone="danger"
                size="compact"
                disabled={!canDiscardFuture || busyId !== null}
                loading={busyId === item.id}
                onPress={() => handleDiscardFuture(item)}
              />
            </View>
          ))}
        </SettingsSection>
      ) : null}

      {otherAlerts.length > 0 ? (
        <SettingsSection title={heading(gt`Other sync notices`)}>
          {otherAlerts.map((item, index) => (
            <View
              key={item.id}
              className={index > 0 ? "gap-2 border-t border-border-subtle p-4" : "gap-2 p-4"}
            >
              <Text className="font-oni-medium text-base text-foreground">{item.title}</Text>
              <Text className="text-sm text-foreground-muted">{item.detail}</Text>
              {item.kind === "workflow_triggers_quarantined" ? (
                <Button
                  label={gt`Resume triggers`}
                  tone="secondary"
                  size="compact"
                  disabled={!canClearWorkflowQuarantine || busyId !== null}
                  loading={busyId === item.id}
                  onPress={() => {
                    void (async () => {
                      setBusyId(item.id);
                      setActionError(null);
                      const result = await clearWorkflowQuarantine({ environmentId, input: {} });
                      setBusyId(null);
                      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                        const cause = squashAtomCommandFailure(result);
                        setActionError(
                          cause instanceof Error
                            ? (errorDisplayMessage(cause, messages) ?? cause.message)
                            : gt`Could not resume workflow triggers.`,
                        );
                      }
                    })();
                  }}
                />
              ) : null}
            </View>
          ))}
        </SettingsSection>
      ) : null}

      <AutoAcceptedSkillUpdatesSection
        environmentId={environmentId}
        machineLabel={environment.label}
        title={heading(gt`Recent skill updates`)}
        joined={joined}
      />
    </View>
  );
}

const AUTO_APPLIED_HISTORY_INPUT = {
  kind: "settings",
} as const;
const APPROVAL_ROLLBACK_NS_PREFIX = "approval-rollback:";

export function AutoAcceptedSkillUpdatesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string;
  readonly title: string;
  readonly joined: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, machineLabel, title, joined } = props;
  const canReadHistory = useAtomValue(
    profileSyncEnvironment.history.permissionAtom(environmentId, AUTO_APPLIED_HISTORY_INPUT),
  );
  const canTrustSkill = useAtomValue(
    profileSyncEnvironment.trustSkillOrigin.permissionAtom(environmentId),
  );
  const canRollbackSkill = useAtomValue(
    profileSyncEnvironment.rollbackSkill.permissionAtom(environmentId),
  );
  const historyQuery = useEnvironmentQuery(
    joined && canReadHistory
      ? profileSyncEnvironment.history({
          environmentId,
          input: AUTO_APPLIED_HISTORY_INPUT,
        })
      : null,
  );
  const trustSkillOrigin = useAtomCommand(profileSyncEnvironment.trustSkillOrigin, {
    reportFailure: false,
  });
  const rollbackSkill = useAtomCommand(profileSyncEnvironment.rollbackSkill, {
    reportFailure: false,
  });
  const revertEntry = useAtomCommand(profileSyncEnvironment.revertEntry, {
    reportFailure: false,
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const records = (historyQuery.data?.settings ?? []).filter(
    (record) => record.ns === "skill-rollback" || record.ns.startsWith(APPROVAL_ROLLBACK_NS_PREFIX),
  );
  if (records.length === 0) return null;

  const handleRevoke = async (skillSlug: string, originMemberId: ProfileMemberId, id: string) => {
    if (!canTrustSkill || busyKey !== null) return;
    setBusyKey(`revoke:${id}`);
    setError(null);
    const result = await trustSkillOrigin({
      environmentId,
      input: { skillSlug, originMemberId, enabled: false },
    });
    setBusyKey(null);
    if (result._tag === "Success") {
      historyQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not revoke auto-accept.`,
      );
    }
  };

  const handleRollback = (skillSlug: string, id: string) => {
    if (!canRollbackSkill || busyKey !== null) return;
    Dialog.confirm({
      title: gt`Roll back ${{ skill: skillSlug }}?`,
      message: gt`Restores the previous approved version of this skill on ${{ machine: machineLabel }} and pauses automatic updates.`,
      confirmText: gt`Roll back`,
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setBusyKey(`rollback:${id}`);
          setError(null);
          const result = await rollbackSkill({
            environmentId,
            input: { skillSlug },
          });
          setBusyKey(null);
          if (result._tag === "Success") {
            historyQuery.refresh();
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

  const handleRevertGeneric = (targetNs: string, key: string, id: string) => {
    if (busyKey !== null) return;
    const itemLabel = describeSyncKey(targetNs, key);
    Dialog.confirm({
      title: gt`Revert ${{ item: itemLabel }}?`,
      message: gt`Restores the previous value on ${{ machine: machineLabel }}.`,
      confirmText: gt`Revert`,
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setBusyKey(`revert:${id}`);
          setError(null);
          const result = await revertEntry({
            environmentId,
            input: { ns: targetNs, key },
          });
          setBusyKey(null);
          if (result._tag === "Success") {
            historyQuery.refresh();
            return;
          }
          if (!isAtomCommandInterrupted(result)) {
            const cause = squashAtomCommandFailure(result);
            setError(
              cause instanceof Error
                ? (errorDisplayMessage(cause, messages) ?? cause.message)
                : gt`Could not revert change.`,
            );
          }
        })();
      },
    });
  };

  const latestIdByTarget = new Map<string, string>();
  for (const rec of records) {
    const isSkill = rec.ns === "skill-rollback";
    const target = isSkill
      ? `skill/${rec.key}`
      : `${rec.ns.slice(APPROVAL_ROLLBACK_NS_PREFIX.length)}/${rec.key}`;
    if (!latestIdByTarget.has(target)) {
      latestIdByTarget.set(target, rec.id);
    }
  }

  return (
    <SettingsSection
      title={title}
      footer={gt`Recently auto-applied changes on ${{ machine: machineLabel }} can be reverted to their previous state in one tap.`}
    >
      {error !== null ? (
        <Text accessibilityRole="alert" className="px-4 pt-3 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {records.slice(0, 8).map((record, index) => {
        const isSkillRollback = record.ns === "skill-rollback";
        const targetNs = isSkillRollback
          ? "skill"
          : record.ns.slice(APPROVAL_ROLLBACK_NS_PREFIX.length);
        const isLatestForTarget = latestIdByTarget.get(`${targetNs}/${record.key}`) === record.id;
        return (
          <View
            key={record.id}
            className={index > 0 ? "gap-2.5 border-t border-border-subtle p-4" : "gap-2.5 p-4"}
          >
            <View className="gap-1">
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <Text className="font-oni-medium text-base text-foreground" numberOfLines={1}>
                  {isSkillRollback ? record.key : describeSyncKey(targetNs, record.key)}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  <RelativeTime timestamp={record.replacedAt} />
                </Text>
              </View>
              {record.diffSummary !== null && record.diffSummary.trim().length > 0 ? (
                <Text className="text-sm text-foreground-muted">{record.diffSummary}</Text>
              ) : null}
            </View>
            <View className="flex-row flex-wrap gap-2">
              {isSkillRollback ? (
                <>
                  <Button
                    label={gt`Revoke auto-accept`}
                    tone="secondary"
                    size="compact"
                    disabled={!canTrustSkill || busyKey !== null}
                    loading={busyKey === `revoke:${record.id}`}
                    onPress={() => void handleRevoke(record.key, record.byMemberId, record.id)}
                  />
                  {isLatestForTarget ? (
                    <Button
                      label={gt`Roll back`}
                      icon="arrow.uturn.backward"
                      tone="danger"
                      size="compact"
                      disabled={!canRollbackSkill || busyKey !== null}
                      loading={busyKey === `rollback:${record.id}`}
                      onPress={() => handleRollback(record.key, record.id)}
                    />
                  ) : null}
                </>
              ) : isLatestForTarget ? (
                <MobileGenericRevertButton
                  environmentId={environmentId}
                  targetNs={targetNs}
                  entryKey={record.key}
                  disabled={busyKey !== null}
                  loading={busyKey === `revert:${record.id}`}
                  onPress={() => handleRevertGeneric(targetNs, record.key, record.id)}
                />
              ) : null}
            </View>
          </View>
        );
      })}
    </SettingsSection>
  );
}

function MobileGenericRevertButton(props: {
  readonly environmentId: EnvironmentId;
  readonly targetNs: string;
  readonly entryKey: string;
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const canRevert = useAtomValue(
    profileSyncEnvironment.revertEntry.permissionAtom(props.environmentId, {
      ns: props.targetNs,
      key: props.entryKey,
    }),
  );
  return (
    <Button
      label={gt`Revert`}
      icon="arrow.uturn.backward"
      tone="danger"
      size="compact"
      disabled={props.disabled || !canRevert}
      loading={props.loading}
      onPress={props.onPress}
    />
  );
}
