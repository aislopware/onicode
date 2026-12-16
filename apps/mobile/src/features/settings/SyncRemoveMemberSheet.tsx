import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProfileMemberId,
  ProfileSyncRemoveMemberResult,
} from "@onicode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironments } from "../../state/environments";
import { profileSyncEnvironment } from "../../state/profileSync";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { admittedChildrenOfMember } from "./profileSync.logic";

export type SyncRemoveMemberSheetParams = {
  readonly environmentId: EnvironmentId;
  readonly targetMemberId: ProfileMemberId;
};

type ChecklistItemId = "bitwarden" | "providers" | "relay" | "network";

export function SyncRemoveMemberSheet({ route }: StaticScreenProps<SyncRemoveMemberSheetParams>) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const { environmentId, targetMemberId } = route.params;
  const { environments } = useEnvironments();
  const hostLabel =
    environments.find((entry) => entry.environmentId === environmentId)?.label ?? gt`This machine`;
  const membersQuery = useEnvironmentQuery(
    profileSyncEnvironment.members({ environmentId, input: {} }),
  );
  const canRemove = useAtomValue(profileSyncEnvironment.removeMember.permissionAtom(environmentId));
  const removeMember = useAtomCommand(profileSyncEnvironment.removeMember, {
    reportFailure: false,
  });

  const [keepAdmittedIds, setKeepAdmittedIds] = useState<ReadonlySet<ProfileMemberId>>(
    () => new Set(),
  );
  const [rollbackRecentExecEntries, setRollbackRecentExecEntries] = useState(true);
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revoked, setRevoked] = useState<ProfileSyncRemoveMemberResult | null>(null);
  const [checkedSteps, setCheckedSteps] = useState<ReadonlySet<ChecklistItemId>>(() => new Set());

  const members = membersQuery.data?.members ?? [];
  const target = members.find((member) => member.memberId === targetMemberId) ?? null;
  const targetLabel = target?.label ?? String(targetMemberId);
  const admittedChildren = admittedChildrenOfMember(members, targetMemberId);

  const toggleKeepAdmitted = (memberId: ProfileMemberId, keep: boolean) => {
    setKeepAdmittedIds((current) => {
      const next = new Set(current);
      if (keep) next.add(memberId);
      else next.delete(memberId);
      return next;
    });
  };

  const toggleChecklist = (id: ChecklistItemId) => {
    setCheckedSteps((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submitRemoval = async () => {
    if (submitting || !canRemove) return;
    setSubmitting(true);
    setError(null);
    const trimmedReason = reason.trim();
    const result = await removeMember({
      environmentId,
      input: {
        memberId: targetMemberId,
        keepAdmitted: [...keepAdmittedIds],
        ...(trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
        revokeSessions: true,
        rollbackRecentExecEntries,
      },
    });
    setSubmitting(false);
    if (result._tag === "Success") {
      setRevoked(result.value);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not remove and revoke this machine.`,
      );
    }
  };

  if (revoked !== null) {
    const checklistItems: ReadonlyArray<{
      readonly id: ChecklistItemId;
      readonly title: string;
      readonly detail: string;
    }> = [
      {
        id: "bitwarden",
        title: gt`Revoke Bitwarden broker access`,
        detail: gt`Revoke active secret leases and remove any paired approver keys belonging to the lost device.`,
      },
      {
        id: "providers",
        title: gt`Revoke provider sign-ins`,
        detail: gt`Sign out or rotate OAuth sessions and API keys for Claude, OpenAI, Cursor, GitHub, and Linear.`,
      },
      {
        id: "relay",
        title: gt`Rotate relay credentials`,
        detail: revoked.rotatedRelayKey
          ? gt`The profile relay encryption key was rotated for future writes. Rotate your S3 or shared folder credentials so the old device cannot delete relay files.`
          : gt`If you use an S3 bucket or synced folder relay, rotate its access credentials.`,
      },
      {
        id: "network",
        title: gt`Remove device from Tailscale and SSH`,
        detail: gt`Revoke the machine's Tailscale node key and remove its SSH keys from other servers.`,
      },
    ];

    return (
      <FitSheet
        header={<SheetHeader title={gt`Machine revoked`} onClose={() => navigation.goBack()} />}
        footer={
          <Button label={gt`Done`} tone="primary" fullWidth onPress={() => navigation.goBack()} />
        }
      >
        <View className="gap-2 rounded-2xl bg-danger/10 p-4">
          <Text className="font-oni-semibold text-base text-foreground">
            {gt`${{ machine: targetLabel }} has been removed and revoked.`}
          </Text>
          <Text className="text-sm text-foreground-muted">
            {gt`Revoked ${{ sessions: revoked.revokedSessionCount }} active sessions, re-authored ${{ reauthored: revoked.reauthoredCount }} shared entries, and purged ${{ purged: revoked.purgedEntries }} entries signed by that machine.`}
            {(revoked.rolledBackExecCount ?? 0) > 0
              ? gt` Rolled back ${{ rolledBack: revoked.rolledBackExecCount ?? 0 }} recent executable change(s).`
              : ""}
          </Text>
          {revoked.revokedPeerLink ? (
            <Text className="text-sm text-foreground-muted">
              <T>Peer links to this machine were revoked.</T>
            </Text>
          ) : null}
        </View>

        {(revoked.staticTokenRevokeChecklist?.length ?? 0) > 0 ? (
          <ListSection
            title={gt`Static tokens & API keys to rotate`}
            footer={gt`Rotate these credentials directly in each provider's settings.`}
          >
            {revoked.staticTokenRevokeChecklist!.map((item, index) => (
              <View
                key={`${item.kind}:${item.label}:${item.target ?? ""}`}
                className={
                  index > 0
                    ? "gap-0.5 border-t border-border-subtle px-4 py-3"
                    : "gap-0.5 px-4 py-3"
                }
              >
                <Text className="font-oni-medium text-base text-foreground">{item.label}</Text>
                {item.target !== undefined ? (
                  <Text className="text-sm text-foreground-muted">{item.target}</Text>
                ) : null}
              </View>
            ))}
          </ListSection>
        ) : null}

        <ListSection
          title={gt`Security follow-up checklist`}
          footer={gt`Complete these steps if the device was lost or stolen.`}
        >
          {checklistItems.map((item, index) => {
            const done = checkedSteps.has(item.id);
            return (
              <Pressable
                key={item.id}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: done }}
                onPress={() => toggleChecklist(item.id)}
                className={
                  index > 0
                    ? "flex-row items-start gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
                    : "flex-row items-start gap-3 px-4 py-3 active:opacity-70"
                }
              >
                <View className="pt-0.5">
                  <SymbolView
                    name={done ? "checkmark.circle.fill" : "circle"}
                    size={20}
                    tintColorClassName={done ? "accent-primary-text" : "accent-icon-muted"}
                  />
                </View>
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text
                    className={
                      done
                        ? "font-oni-medium text-base text-foreground-muted line-through"
                        : "font-oni-medium text-base text-foreground"
                    }
                  >
                    {item.title}
                  </Text>
                  <Text className="text-sm text-foreground-muted">{item.detail}</Text>
                </View>
              </Pressable>
            );
          })}
        </ListSection>
      </FitSheet>
    );
  }

  return (
    <FitSheet
      header={
        <SheetHeader
          title={gt`Remove & revoke machine`}
          subtitle={hostLabel}
          dismissDisabled={submitting}
          onCancel={() => navigation.goBack()}
        />
      }
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      footer={
        <Button
          label={gt`Remove & revoke ${{ machine: targetLabel }}`}
          icon="trash"
          tone="danger"
          fullWidth
          disabled={!canRemove || submitting || target === null || target.isSelf}
          loading={submitting}
          onPress={() => void submitRemoval()}
        />
      }
    >
      <View className="gap-2 rounded-2xl border border-danger/30 bg-danger/10 p-4">
        <View className="flex-row items-center gap-2">
          <SymbolView
            name="exclamationmark.triangle"
            size={18}
            tintColorClassName="accent-danger-foreground"
          />
          <Text className="min-w-0 flex-1 font-oni-semibold text-base text-danger-foreground">
            <T>
              Revoke <Var>{targetLabel}</Var>
            </T>
          </Text>
        </View>
        <Text className="text-sm leading-5 text-foreground">
          <T>
            Removing this machine permanently blocks it from syncing, revokes its auth sessions and
            peer links across connected machines, and rotates relay encryption keys.
          </T>
        </Text>
      </View>

      {!canRemove ? (
        <Text className="px-1 text-sm text-danger-foreground">
          <T>
            This session needs access, settings, and provider permissions to remove a synced
            machine.
          </T>
        </Text>
      ) : null}

      {admittedChildren.length > 0 ? (
        <ListSection
          title={gt`Machines admitted by ${{ machine: targetLabel }}`}
          footer={gt`Off by default. Leave off to automatically reject machines added by a lost or stolen laptop. Turn on only for machines you recognize and want to keep in this profile.`}
        >
          {admittedChildren.map(({ member, hasOtherActiveAdmitter }, index) => (
            <View
              key={member.memberId}
              {...(index > 0 ? { className: "border-t border-border-subtle" } : {})}
            >
              <ListToggleRow
                icon="desktopcomputer"
                label={member.label}
                description={
                  hasOtherActiveAdmitter
                    ? gt`Also endorsed by another active machine.`
                    : gt`Will be rejected unless you keep it.`
                }
                value={keepAdmittedIds.has(member.memberId)}
                disabled={submitting || !canRemove}
                onValueChange={(keep) => toggleKeepAdmitted(member.memberId, keep)}
              />
            </View>
          ))}
        </ListSection>
      ) : (
        <Text className="px-1 text-sm text-foreground-muted">
          {gt`No other active machines were admitted by ${{ machine: targetLabel }}.`}
        </Text>
      )}

      <ListSection title={gt`Recent executable changes`}>
        <ListToggleRow
          icon="arrow.uturn.backward"
          label={gt`Roll back recent changes (24h)`}
          description={gt`Revert skills, plugins, MCP servers, and workflows authored by ${{ machine: targetLabel }} in the last 24 hours.`}
          value={rollbackRecentExecEntries}
          disabled={submitting || !canRemove}
          onValueChange={setRollbackRecentExecEntries}
        />
      </ListSection>

      <ListSection title={gt`Reason (optional)`}>
        <View className="px-4 py-3">
          <AppTextInput
            accessibilityLabel={gt`Reason for removing machine`}
            placeholder={gt`Lost or stolen laptop`}
            value={reason}
            onChangeText={setReason}
            editable={!submitting && canRemove}
            returnKeyType="done"
            className="min-h-10 text-base text-foreground"
          />
        </View>
      </ListSection>

      {error !== null ? (
        <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </FitSheet>
  );
}
