import { useAtomValue } from "@effect/atom-react";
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
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CloudIcon,
  DownloadIcon,
  FolderGit2Icon,
  FolderOpenIcon,
  HardDriveIcon,
  Link2Icon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ServerIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  Unlink2Icon,
  UploadIcon,
  UserRoundXIcon,
} from "~/icons";
import { useRef, useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { readLocalApi } from "../../localApi";
import { useProjects } from "../../state/entities";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../state/environments";
import {
  offersProfileSync,
  profileSyncEnvironment,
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
import { toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import {
  admittedChildrenOf,
  downloadEncryptedProfileBackup,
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
    (env) => env.connection.phase === "connected" && offersProfileSync(env.serverConfig),
  );
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const activeEnvironment =
    syncEnvironments.find((env) => env.environmentId === selectedEnvId) ??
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
  onSelectEnvironment,
  tab,
  onTabChange,
  totalAttentionCount,
}: {
  readonly environment: EnvironmentPresentation;
  readonly allSyncEnvironments: ReadonlyArray<EnvironmentPresentation>;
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

  const reconcileCommand = useAtomCommand(profileSyncEnvironment.reconcile, {
    reportFailure: false,
  });
  const createCommand = useAtomCommand(profileSyncEnvironment.create, { reportFailure: false });
  const leaveCommand = useAtomCommand(profileSyncEnvironment.leave, { reportFailure: false });
  const startCleanEpochCommand = useAtomCommand(profileSyncEnvironment.startCleanEpoch, {
    reportFailure: false,
  });

  const [reconciling, setReconciling] = useState(false);
  const [createProfileName, setCreateProfileName] = useState("Personal");
  const [createAlwaysOn, setCreateAlwaysOn] = useState(false);
  const [creating, setCreating] = useState(false);
  const [joinWizardOpen, setJoinWizardOpen] = useState(false);
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [removingMember, setRemovingMember] = useState<ProfileSyncMemberSummary | null>(null);
  const [cleanEpochOpen, setCleanEpochOpen] = useState(false);
  const [startingCleanEpoch, setStartingCleanEpoch] = useState(false);

  const status = statusQuery.data;
  const members = membersQuery.data?.members ?? [];
  const inProfile = status !== null && status.profileId !== null;
  const managedPolicy = environment.serverConfig?.managedPolicy;
  const syncPolicyDenial =
    status?.policyDeniedReason ?? managedCapabilityDenial(managedPolicy, "profileSync");
  const relayPolicyDenial = managedCapabilityDenial(managedPolicy, "profileSyncRelay");

  const handleSyncNow = async () => {
    setReconciling(true);
    const result = await reconcileCommand({ environmentId, input: { force: true } });
    setReconciling(false);
    if (result._tag === "Success") {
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
      input: { profileName: trimmed, alwaysOn: createAlwaysOn },
    });
    setCreating(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Sync profile created`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not create sync profile`,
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
              End-to-end signed settings, providers, memory, instructions, and approval-gated
              capabilities.
            </T>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {allSyncEnvironments.length > 1 ? (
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
              description={gt`Start a new profile on ${{ machine: environment.label }}. Other machines can then join with client-brokered admission.`}
            >
              <SettingsRow
                title={gt`Profile name`}
                description={gt`Shown on every machine that joins this profile.`}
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
                title={gt`Always-on hub`}
                description={gt`Enable on desktops or servers that stay online so laptops behind NAT can dial in.`}
                control={
                  <Switch
                    checked={createAlwaysOn}
                    disabled={!canCreate || syncPolicyDenial !== undefined}
                    onCheckedChange={setCreateAlwaysOn}
                    aria-label={gt`Always-on hub`}
                  />
                }
              />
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
            <SettingsSection
              id="sync-profile-status"
              title={status.profileName ?? gt`Sync profile`}
              description={gt`Profile ID: ${{ id: status.profileId ?? "" }}`}
              headerAction={
                <div className="flex items-center gap-1.5">
                  {allSyncEnvironments.length > 1 ? (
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
                title={gt`Status`}
                description={
                  status.lastReconciledAt
                    ? gt`Last reconciled ${{ time: formatRelativeTimeLabel(status.lastReconciledAt) }}.`
                    : gt`Waiting for first reconciliation.`
                }
                control={
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge size="sm" variant="secondary">
                      <span className="tabular-nums">
                        {gt`${{ connected: status.connectedPeerCount }}/${{ total: Math.max(0, status.memberCount - 1) }} peers connected`}
                      </span>
                    </Badge>
                    <ClockBadge clockState={status.clockState} />
                  </div>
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
            </SettingsSection>

            <SettingsSection
              id="sync-member-roster"
              title={gt`Machines in this profile`}
              description={gt`Active, disputed, and removed members verified by signed admission edges.`}
            >
              {members.length === 0 ? (
                <SettingsRow
                  title={<T>Loading roster…</T>}
                  description={<T>Reading signed member entries from this machine.</T>}
                />
              ) : (
                members.map((member) => (
                  <MemberRosterRow
                    key={member.memberId}
                    member={member}
                    relayEnabled={status.relay?.enabled === true}
                    canRemove={canRemoveMember && !member.isSelf && member.status !== "removed"}
                    onRemove={() => setRemovingMember(member)}
                  />
                ))
              )}
            </SettingsSection>

            <SettingsSection
              id="sync-clean-epoch"
              title={gt`Maintenance`}
              description={gt`Reset tombstone history by creating a fresh profile epoch from live winning entries.`}
            >
              <SettingsRow
                title={gt`Start clean profile epoch`}
                description={gt`Creates a new profile ID from current live settings and re-authors winners without old tombstones.`}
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
          }}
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
      return gt`SSH tunnel`;
    case "pipe":
      return gt`Blind pipe`;
    case "relay":
      return gt`Relay`;
    case "offline":
      return gt`Offline`;
  }
}

function MemberRosterRow({
  member,
  relayEnabled,
  canRemove,
  onRemove,
}: {
  readonly member: ProfileSyncMemberSummary;
  readonly relayEnabled: boolean;
  readonly canRemove: boolean;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const transport = inferMemberTransport(member, relayEnabled);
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
          {member.alwaysOn ? (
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
        </span>
      }
      description={
        <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{transportBadgeLabel(transport, gt)}</span>
          <span>·</span>
          <span>
            {member.lastSyncedAt
              ? gt`Last synced ${{ time: formatRelativeTimeLabel(member.lastSyncedAt) }}`
              : gt`Never synced`}
          </span>
        </span>
      }
      control={
        canRemove ? (
          <Button size="xs" variant="ghost" onClick={onRemove}>
            <UserRoundXIcon className="size-3.5" />
            <T>Remove & revoke…</T>
          </Button>
        ) : null
      }
    />
  );
}

function JoinProfileWizardDialog({
  environments,
  onClose,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly onClose: () => void;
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
  const [selectedJoinerId, setSelectedJoinerId] = useState<EnvironmentId | null>(null);
  const admitterId =
    selectedAdmitterId !== null &&
    joinedEnvs.some((env) => env.environmentId === selectedAdmitterId)
      ? selectedAdmitterId
      : (joinedEnvs[0]?.environmentId ?? null);
  const joinerId =
    selectedJoinerId !== null && unjoinedEnvs.some((env) => env.environmentId === selectedJoinerId)
      ? selectedJoinerId
      : (unjoinedEnvs[0]?.environmentId ?? null);
  const [alwaysOn, setAlwaysOn] = useState(false);
  const [step, setStep] = useState<"idle" | "prepare" | "admit" | "complete">("idle");
  const [error, setError] = useState<string | null>(null);

  const prepareJoin = useAtomCommand(profileSyncEnvironment.prepareJoin, { reportFailure: false });
  const admit = useAtomCommand(profileSyncEnvironment.admit, { reportFailure: false });
  const completeJoin = useAtomCommand(profileSyncEnvironment.completeJoin, {
    reportFailure: false,
  });

  const canPrepare = useAtomValue(profileSyncEnvironment.prepareJoin.permissionAtom(joinerId));
  const canAdmit = useAtomValue(profileSyncEnvironment.admit.permissionAtom(admitterId));
  const canComplete = useAtomValue(profileSyncEnvironment.completeJoin.permissionAtom(joinerId));

  const runJoin = async () => {
    if (admitterId === null || joinerId === null) return;
    setError(null);
    setStep("prepare");
    const prepared = await prepareJoin({ environmentId: joinerId, input: {} });
    if (prepared._tag !== "Success") {
      setStep("idle");
      setError(formatEnvironmentQueryError(prepared.cause, messages));
      return;
    }

    setStep("admit");
    const admitted = await admit({
      environmentId: admitterId,
      input: { candidate: prepared.value, alwaysOn },
    });
    if (admitted._tag !== "Success") {
      setStep("idle");
      setError(formatEnvironmentQueryError(admitted.cause, messages));
      return;
    }

    setStep("complete");
    const completed = await completeJoin({
      environmentId: joinerId,
      input: { bundle: admitted.value, alwaysOn },
    });
    setStep("idle");
    if (completed._tag !== "Success") {
      setError(formatEnvironmentQueryError(completed.cause, messages));
      return;
    }

    toastManager.add({
      type: "success",
      title: gt`Machine joined sync profile`,
    });
    onClose();
  };

  const busy = step !== "idle";
  const ready =
    admitterId !== null &&
    joinerId !== null &&
    admitterId !== joinerId &&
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
            <T>Add machine to sync profile</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              This desktop client brokers a signed admission directly between an existing profile
              member and a new connected machine.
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
                    <T>Connect an unjoined machine before starting the join wizard.</T>
                  )}
                </AlertDescription>
              </Alert>
            ) : (
              <>
                <div className="grid gap-1.5">
                  <Label>
                    <T>Admitting member (already in profile)</T>
                  </Label>
                  <Select
                    value={admitterId ?? ""}
                    onValueChange={(next) => {
                      if (typeof next === "string") setSelectedAdmitterId(next as EnvironmentId);
                    }}
                    disabled={busy}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Admitting member`}>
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

                <div className="grid gap-1.5">
                  <Label>
                    <T>Machine to join</T>
                  </Label>
                  <Select
                    value={joinerId ?? ""}
                    onValueChange={(next) => {
                      if (typeof next === "string") setSelectedJoinerId(next as EnvironmentId);
                    }}
                    disabled={busy}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Machine to join`}>
                      <SelectValue>
                        {unjoinedEnvs.find((env) => env.environmentId === joinerId)?.label ?? ""}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="start">
                      {unjoinedEnvs.map((env) => (
                        <SelectItem key={env.environmentId} value={env.environmentId}>
                          {env.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>

                <label
                  htmlFor="join-always-on"
                  className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                >
                  <Checkbox
                    id="join-always-on"
                    checked={alwaysOn}
                    disabled={busy}
                    onCheckedChange={(next) => setAlwaysOn(next === true)}
                  />
                  <span>
                    <T>Mark joining machine as an always-on hub</T>
                  </span>
                </label>
              </>
            )}

            {busy ? (
              <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner size="sm" />
                {step === "prepare" ? (
                  <T>Generating member keys on joining machine…</T>
                ) : step === "admit" ? (
                  <T>Signing admission edge on admitting machine…</T>
                ) : (
                  <T>Installing signed join bundle…</T>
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
            <T>Admit & join</T>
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
                </p>
              </div>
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
  const canSubmitRelay =
    !relayReadOnly &&
    !savingRelay &&
    ((relayKind === "none" && relayConfigured) ||
      (relayKind === "folder" && folderPath.trim().length > 0) ||
      (relayKind === "s3" && s3Endpoint.trim().length > 0 && s3Bucket.trim().length > 0));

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
              <Label htmlFor="relay-s3-access-key">
                <T>Access key ID (stored locally)</T>
              </Label>
              <Input
                id="relay-s3-access-key"
                size="sm"
                value={s3AccessKeyId}
                onChange={(event) => setS3AccessKeyId(event.target.value)}
                autoComplete="off"
                disabled={relayReadOnly}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="relay-s3-secret-key">
                <T>Secret access key (stored locally)</T>
              </Label>
              <Input
                id="relay-s3-secret-key"
                size="sm"
                type="password"
                value={s3SecretAccessKey}
                onChange={(event) => setS3SecretAccessKey(event.target.value)}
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
