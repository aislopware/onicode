import { useAtomValue } from "@effect/atom-react";
import { describeSyncKey } from "@onicode/client-runtime/state/profileSyncHealth";
import {
  type EnvironmentId,
  type ProfileMemberId,
  type ProfileSyncAttentionItem,
  type ProfileSyncPendingApproval,
  type ProjectId,
} from "@onicode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CheckCheckIcon,
  CheckIcon,
  ClockAlertIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  KeyRoundIcon,
  LockIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  XIcon,
} from "~/icons";
import { useState } from "react";

import {
  profileSyncEnvironment,
  useProfileSyncAttentionSummary,
  type EnvironmentAttentionBucket,
} from "../../state/profileSync";
import { groupPendingApprovalsAcrossMachines } from "../settings/SyncedMachinesSettings.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { formatRelativeTimeLabel } from "../../timestampFormat";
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
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export interface PeerApprovalCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

function namespaceLabel(ns: string, gt: ReturnType<typeof useGT>): string {
  switch (ns) {
    case "skill":
      return gt`Skill`;
    case "plugin":
      return gt`Plugin`;
    case "mcp":
      return gt`MCP server`;
    case "workflow":
      return gt`Workflow`;
    case "provider-exec":
      return gt`Provider runtime`;
    case "device-host":
      return gt`Device host`;
    case "theme-css":
      return gt`Theme CSS`;
    case "settings-exec":
      return gt`Executable setting`;
    case "repo-exec":
      return gt`Repo scripts / MCP`;
    case "relay":
      return gt`Sync relay`;
    case "text-generator":
      return gt`Text generator`;
    case "usage-source":
      return gt`Usage limit source`;
    case "source-control-exec":
      return gt`Source control host`;
    default:
      return ns;
  }
}

function formatCountdown(isoTimestamp: string): string {
  const targetMs = Date.parse(isoTimestamp);
  if (Number.isNaN(targetMs)) return isoTimestamp;
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) return "now";
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

function parseRepoPromptDetail(detail: string): {
  readonly projectId?: ProjectId;
  readonly repoScopeKey?: string;
} {
  try {
    const parsed: unknown = JSON.parse(detail);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const projectId =
        typeof record.projectId === "string" ? (record.projectId as ProjectId) : undefined;
      const repoScopeKey =
        typeof record.repoScopeKey === "string" ? record.repoScopeKey : undefined;
      return {
        ...(projectId !== undefined ? { projectId } : {}),
        ...(repoScopeKey !== undefined ? { repoScopeKey } : {}),
      };
    }
  } catch {}
  return {};
}

export interface NeedsAttentionPanelProps {
  readonly environmentId?: EnvironmentId | null;
  readonly onNavigateAway?: () => void;
  readonly bucketsOverride?: ReadonlyArray<EnvironmentAttentionBucket>;
  readonly onApproveOverride?: (input: {
    readonly environmentId: EnvironmentId;
    readonly ns: string;
    readonly key: string;
    readonly execHash: string;
  }) => Promise<boolean>;
  readonly onRejectOverride?: (input: {
    readonly environmentId: EnvironmentId;
    readonly ns: string;
    readonly key: string;
  }) => Promise<boolean>;
  readonly onTrustSkillOriginOverride?: (input: {
    readonly environmentId: EnvironmentId;
    readonly skillSlug: string;
    readonly originMemberId: ProfileMemberId;
    readonly enabled: boolean;
  }) => Promise<boolean>;
  readonly onRollbackSkillOverride?: (input: {
    readonly environmentId: EnvironmentId;
    readonly skillSlug: string;
  }) => Promise<boolean>;
  readonly onDiscardFutureOverride?: (input: {
    readonly environmentId: EnvironmentId;
    readonly ns: string;
    readonly key: string;
  }) => Promise<boolean>;
}

export function NeedsAttentionPanel({
  environmentId = null,
  onNavigateAway,
  bucketsOverride,
  onApproveOverride,
  onRejectOverride,
  onTrustSkillOriginOverride,
  onRollbackSkillOverride,
  onDiscardFutureOverride,
}: NeedsAttentionPanelProps) {
  const gt = useGT();
  const liveSummary = useProfileSyncAttentionSummary();
  const approveBatchCommand = useAtomCommand(profileSyncEnvironment.approveBatch, {
    reportFailure: false,
  });
  const rejectBatchCommand = useAtomCommand(profileSyncEnvironment.rejectBatch, {
    reportFailure: false,
  });
  const [batchBusy, setBatchBusy] = useState<"approve" | "reject" | null>(null);
  const [pendingBatchConfirm, setPendingBatchConfirm] = useState<{
    readonly buckets: ReadonlyArray<EnvironmentAttentionBucket>;
    readonly itemCount: number;
    readonly machineCount: number;
  } | null>(null);
  const allBuckets = bucketsOverride ?? liveSummary.buckets;
  const visibleBuckets =
    environmentId === null
      ? allBuckets
      : allBuckets.filter((bucket) => bucket.environmentId === environmentId);
  const joinedHistoryEnvs =
    bucketsOverride !== undefined
      ? []
      : (liveSummary.joinedEnvironments ?? []).filter(
          (env) => environmentId === null || env.environmentId === environmentId,
        );
  const bucketedEnvIds = new Set(visibleBuckets.map((bucket) => bucket.environmentId));
  const extraHistoryEnvs = joinedHistoryEnvs.filter(
    (env) => !bucketedEnvIds.has(env.environmentId),
  );

  if (visibleBuckets.length === 0) {
    return (
      <div className="flex flex-col gap-5">
        <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-border bg-card px-6 py-10 text-center">
          <ShieldCheckIcon aria-hidden className="size-6 text-muted-foreground" />
          <p className="text-sm font-medium text-foreground">
            <T>Everything is up to date</T>
          </p>
          <p className="max-w-sm text-xs text-muted-foreground">
            <T>
              No synced items are waiting for approval or local action on your connected machines.
            </T>
          </p>
        </div>
        {joinedHistoryEnvs.map((env) => (
          <AutoAcceptedSkillHistory
            key={env.environmentId}
            environmentId={env.environmentId}
            {...(joinedHistoryEnvs.length > 1 ? { machineLabel: env.label } : {})}
            {...(onTrustSkillOriginOverride ? { onTrustSkillOriginOverride } : {})}
            {...(onRollbackSkillOverride ? { onRollbackSkillOverride } : {})}
          />
        ))}
      </div>
    );
  }

  // In fleet view (`environmentId === null`), deduplicate identical approvals across machines
  // into one card so each exec-bearing change can be reviewed or batch-applied fleet-wide.
  const groupedApprovals =
    environmentId === null ? groupPendingApprovalsAcrossMachines(visibleBuckets) : [];

  const handleBatchApprovals = async (
    action: "approve" | "reject",
    targetBuckets: ReadonlyArray<EnvironmentAttentionBucket>,
  ) => {
    setBatchBusy(action);
    let succeededCount = 0;
    let failedCount = 0;
    for (const bucket of targetBuckets) {
      if (bucket.approvals.length === 0) continue;
      if (action === "approve" && onApproveOverride) {
        for (const item of bucket.approvals) {
          const ok = await onApproveOverride({
            environmentId: bucket.environmentId,
            ns: item.ns,
            key: item.key,
            execHash: item.execHash,
          });
          if (ok) succeededCount += 1;
          else failedCount += 1;
        }
      } else if (action === "reject" && onRejectOverride) {
        for (const item of bucket.approvals) {
          const ok = await onRejectOverride({
            environmentId: bucket.environmentId,
            ns: item.ns,
            key: item.key,
          });
          if (ok) succeededCount += 1;
          else failedCount += 1;
        }
      } else if (action === "approve") {
        const res = await approveBatchCommand({
          environmentId: bucket.environmentId,
          input: {
            items: bucket.approvals.map((item) => ({
              ns: item.ns,
              key: item.key,
              execHash: item.execHash,
            })),
          },
        });
        if (res._tag === "Success") {
          succeededCount += res.value.approvedCount;
          failedCount += res.value.failedCount;
        } else {
          failedCount += bucket.approvals.length;
        }
      } else {
        const res = await rejectBatchCommand({
          environmentId: bucket.environmentId,
          input: {
            items: bucket.approvals.map((item) => ({
              ns: item.ns,
              key: item.key,
              execHash: item.execHash,
            })),
          },
        });
        if (res._tag === "Success") {
          succeededCount += res.value.rejectedCount;
          failedCount += res.value.failedCount;
        } else {
          failedCount += bucket.approvals.length;
        }
      }
    }
    setBatchBusy(null);
    if (failedCount > 0) {
      toastManager.add({
        type: "warning",
        title:
          action === "approve"
            ? gt`Approved ${{ ok: succeededCount }}, ${{ failed: failedCount }} failed`
            : gt`Rejected ${{ ok: succeededCount }}, ${{ failed: failedCount }} failed`,
      });
    } else if (succeededCount > 0) {
      toastManager.add({
        type: "success",
        title:
          action === "approve"
            ? gt`Approved ${{ count: succeededCount }} pending changes`
            : gt`Rejected ${{ count: succeededCount }} pending changes`,
      });
    }
  };

  if (environmentId === null) {
    const attentionBuckets = visibleBuckets.filter((bucket) => bucket.attention.length > 0);
    return (
      <div className="flex flex-col gap-5">
        {groupedApprovals.length > 0 ? (
          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-medium text-foreground">
                  <T>Pending approvals</T>
                </h3>
                <Badge size="sm" variant="secondary">
                  <span className="tabular-nums">{groupedApprovals.length}</span>
                </Badge>
              </div>
              {groupedApprovals.length > 1 ? (
                <BatchApprovalButtons
                  buckets={visibleBuckets}
                  batchBusy={batchBusy}
                  hasApproveOverride={onApproveOverride !== undefined}
                  hasRejectOverride={onRejectOverride !== undefined}
                  onReject={() => void handleBatchApprovals("reject", visibleBuckets)}
                  onRequestApprove={() => {
                    const targetBuckets = visibleBuckets.filter((b) => b.approvals.length > 0);
                    setPendingBatchConfirm({
                      buckets: targetBuckets,
                      itemCount: targetBuckets.reduce((sum, b) => sum + b.approvals.length, 0),
                      machineCount: targetBuckets.length,
                    });
                  }}
                />
              ) : null}
            </div>
            {groupedApprovals.map((group) => {
              const primaryMachine = group.machines[0]!;
              const peers = group.machines.slice(1);
              return (
                <PendingApprovalCard
                  key={group.groupKey}
                  environmentId={primaryMachine.environmentId}
                  machineLabel={primaryMachine.label}
                  approval={group.approval}
                  peerCandidates={peers}
                  {...(onApproveOverride ? { onApproveOverride } : {})}
                  {...(onRejectOverride ? { onRejectOverride } : {})}
                  {...(onTrustSkillOriginOverride ? { onTrustSkillOriginOverride } : {})}
                />
              );
            })}
          </section>
        ) : null}

        {pendingBatchConfirm !== null ? (
          <AlertDialog
            open
            onOpenChange={(open) => {
              if (!open) setPendingBatchConfirm(null);
            }}
          >
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  <T>Approve all pending executable changes?</T>
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {gt`This will approve ${{ count: pendingBatchConfirm.itemCount }} pending executable change(s) across ${{ machines: pendingBatchConfirm.machineCount }} machine(s).`}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" size="sm" />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <Button
                  size="sm"
                  disabled={batchBusy !== null}
                  onClick={() => {
                    const target = pendingBatchConfirm.buckets;
                    setPendingBatchConfirm(null);
                    void handleBatchApprovals("approve", target);
                  }}
                >
                  <T>Approve all</T>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        ) : null}

        {attentionBuckets.map((bucket) => (
          <section key={bucket.environmentId} className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-foreground">
                {gt`Needs attention on ${{ machine: bucket.label }}`}
              </h3>
              <Badge size="sm" variant={bucket.hasCritical ? "warning" : "secondary"}>
                <span className="tabular-nums">{bucket.attention.length}</span>
              </Badge>
            </div>
            {bucket.attention.map((item) => (
              <AttentionNoticeCard
                key={`${bucket.environmentId}:${item.id}`}
                environmentId={bucket.environmentId}
                machineLabel={bucket.label}
                item={item}
                {...(onNavigateAway ? { onNavigateAway } : {})}
                {...(onDiscardFutureOverride ? { onDiscardFutureOverride } : {})}
              />
            ))}
          </section>
        ))}

        {bucketsOverride === undefined
          ? joinedHistoryEnvs.map((env) => (
              <AutoAcceptedSkillHistory
                key={env.environmentId}
                environmentId={env.environmentId}
                {...(joinedHistoryEnvs.length > 1 ? { machineLabel: env.label } : {})}
                {...(onTrustSkillOriginOverride ? { onTrustSkillOriginOverride } : {})}
                {...(onRollbackSkillOverride ? { onRollbackSkillOverride } : {})}
              />
            ))
          : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {visibleBuckets.map((bucket) => {
        const peerCandidatesFor = (
          approval: ProfileSyncPendingApproval,
        ): ReadonlyArray<PeerApprovalCandidate> =>
          allBuckets
            .filter(
              (other) =>
                other.environmentId !== bucket.environmentId &&
                other.approvals.some(
                  (candidate) =>
                    candidate.ns === approval.ns &&
                    candidate.key === approval.key &&
                    candidate.execHash === approval.execHash,
                ),
            )
            .map((other) => ({
              environmentId: other.environmentId,
              label: other.label,
            }));

        return (
          <section key={bucket.environmentId} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-medium text-foreground">
                  {gt`Needs attention on ${{ machine: bucket.label }}`}
                </h3>
                <Badge size="sm" variant={bucket.hasCritical ? "warning" : "secondary"}>
                  <span className="tabular-nums">{bucket.totalCount}</span>
                </Badge>
              </div>
              {bucket.approvals.length > 1 ? (
                <BatchApprovalButtons
                  buckets={[bucket]}
                  batchBusy={batchBusy}
                  hasApproveOverride={onApproveOverride !== undefined}
                  hasRejectOverride={onRejectOverride !== undefined}
                  onReject={() => void handleBatchApprovals("reject", [bucket])}
                  onRequestApprove={() => {
                    setPendingBatchConfirm({
                      buckets: [bucket],
                      itemCount: bucket.approvals.length,
                      machineCount: 1,
                    });
                  }}
                />
              ) : null}
            </div>

            {bucket.approvals.map((approval) => (
              <PendingApprovalCard
                key={`${bucket.environmentId}:${approval.ns}:${approval.key}:${approval.execHash}`}
                environmentId={bucket.environmentId}
                machineLabel={bucket.label}
                approval={approval}
                peerCandidates={peerCandidatesFor(approval)}
                {...(onApproveOverride ? { onApproveOverride } : {})}
                {...(onRejectOverride ? { onRejectOverride } : {})}
                {...(onTrustSkillOriginOverride ? { onTrustSkillOriginOverride } : {})}
              />
            ))}

            {bucket.attention.map((item) => (
              <AttentionNoticeCard
                key={`${bucket.environmentId}:${item.id}`}
                environmentId={bucket.environmentId}
                machineLabel={bucket.label}
                item={item}
                {...(onNavigateAway ? { onNavigateAway } : {})}
                {...(onDiscardFutureOverride ? { onDiscardFutureOverride } : {})}
              />
            ))}

            {bucketsOverride === undefined ? (
              <AutoAcceptedSkillHistory
                environmentId={bucket.environmentId}
                {...(onTrustSkillOriginOverride ? { onTrustSkillOriginOverride } : {})}
                {...(onRollbackSkillOverride ? { onRollbackSkillOverride } : {})}
              />
            ) : null}
          </section>
        );
      })}
      {extraHistoryEnvs.map((env) => (
        <AutoAcceptedSkillHistory
          key={env.environmentId}
          environmentId={env.environmentId}
          machineLabel={env.label}
          {...(onTrustSkillOriginOverride ? { onTrustSkillOriginOverride } : {})}
          {...(onRollbackSkillOverride ? { onRollbackSkillOverride } : {})}
        />
      ))}
      {pendingBatchConfirm !== null ? (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setPendingBatchConfirm(null);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <T>Approve all pending executable changes?</T>
              </AlertDialogTitle>
              <AlertDialogDescription>
                {gt`This will approve ${{ count: pendingBatchConfirm.itemCount }} pending executable change(s) across ${{ machines: pendingBatchConfirm.machineCount }} machine(s).`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" size="sm" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                size="sm"
                disabled={batchBusy !== null}
                onClick={() => {
                  const target = pendingBatchConfirm.buckets;
                  setPendingBatchConfirm(null);
                  void handleBatchApprovals("approve", target);
                }}
              >
                <T>Approve all</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </div>
  );
}

function BatchApprovalButtons({
  buckets,
  batchBusy,
  hasApproveOverride,
  hasRejectOverride,
  onReject,
  onRequestApprove,
}: {
  readonly buckets: ReadonlyArray<EnvironmentAttentionBucket>;
  readonly batchBusy: "approve" | "reject" | null;
  readonly hasApproveOverride: boolean;
  readonly hasRejectOverride: boolean;
  readonly onReject: () => void;
  readonly onRequestApprove: () => void;
}) {
  const firstBucket = buckets.find((b) => b.approvals.length > 0);
  const firstItems = (firstBucket?.approvals ?? []).map((item) => ({
    ns: item.ns,
    key: item.key,
    execHash: item.execHash,
  }));
  const canApproveBatch = useAtomValue(
    profileSyncEnvironment.approveBatch.permissionAtom(firstBucket?.environmentId ?? null, {
      items: firstItems,
    }),
  );
  const canRejectBatch = useAtomValue(
    profileSyncEnvironment.rejectBatch.permissionAtom(firstBucket?.environmentId ?? null, {
      items: firstItems,
    }),
  );
  return (
    <div className="flex items-center gap-1.5">
      <Button
        size="xs"
        variant="outline"
        disabled={batchBusy !== null || (!hasRejectOverride && !canRejectBatch)}
        onClick={onReject}
      >
        {batchBusy === "reject" ? <Spinner size="sm" /> : <XIcon className="size-3" />}
        <T>Reject all</T>
      </Button>
      <Button
        size="xs"
        disabled={batchBusy !== null || (!hasApproveOverride && !canApproveBatch)}
        onClick={onRequestApprove}
      >
        {batchBusy === "approve" ? <Spinner size="sm" /> : <CheckCheckIcon className="size-3.5" />}
        <T>Approve all</T>
      </Button>
    </div>
  );
}

function PeerApprovalCheckbox({
  primaryEnvironmentId,
  peer,
  approval,
  checked,
  busy,
  bypassPermission,
  onToggle,
}: {
  readonly primaryEnvironmentId: EnvironmentId;
  readonly peer: PeerApprovalCandidate;
  readonly approval: Pick<ProfileSyncPendingApproval, "ns" | "key">;
  readonly checked: boolean;
  readonly busy: boolean;
  readonly bypassPermission: boolean;
  readonly onToggle: (peerEnvId: EnvironmentId, checked: boolean) => void;
}) {
  const canApprovePeer = useAtomValue(
    profileSyncEnvironment.approve.permissionAtom(peer.environmentId, {
      ns: approval.ns,
      key: approval.key,
    }),
  );
  const allowed = bypassPermission || canApprovePeer;
  const checkboxId = `approve-peer-${primaryEnvironmentId}-${approval.key}-${peer.environmentId}`;
  return (
    <label
      htmlFor={checkboxId}
      className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
    >
      <Checkbox
        id={checkboxId}
        checked={allowed && checked}
        disabled={busy || !allowed}
        onCheckedChange={(next) => onToggle(peer.environmentId, next === true)}
      />
      <span>{peer.label}</span>
    </label>
  );
}

function PendingApprovalCard({
  environmentId,
  machineLabel,
  approval,
  peerCandidates,
  onApproveOverride,
  onRejectOverride,
  onTrustSkillOriginOverride,
}: {
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string;
  readonly approval: ProfileSyncPendingApproval;
  readonly peerCandidates: ReadonlyArray<PeerApprovalCandidate>;
  readonly onApproveOverride?: NeedsAttentionPanelProps["onApproveOverride"];
  readonly onRejectOverride?: NeedsAttentionPanelProps["onRejectOverride"];
  readonly onTrustSkillOriginOverride?: NeedsAttentionPanelProps["onTrustSkillOriginOverride"];
}) {
  const gt = useGT();
  const approvalScopeInput = { ns: approval.ns, key: approval.key };
  const canApprove = useAtomValue(
    profileSyncEnvironment.approve.permissionAtom(environmentId, approvalScopeInput),
  );
  const canReject = useAtomValue(
    profileSyncEnvironment.rejectApproval.permissionAtom(environmentId, approvalScopeInput),
  );
  const canTrustSkill = useAtomValue(
    profileSyncEnvironment.trustSkillOrigin.permissionAtom(environmentId),
  );
  const approveCommand = useAtomCommand(profileSyncEnvironment.approve, { reportFailure: false });
  const rejectCommand = useAtomCommand(profileSyncEnvironment.rejectApproval, {
    reportFailure: false,
  });
  const trustSkillCommand = useAtomCommand(profileSyncEnvironment.trustSkillOrigin, {
    reportFailure: false,
  });

  // Peers start unchecked so exec-bearing changes are opted into explicitly per machine.
  const [peerOverrides, setPeerOverrides] = useState<ReadonlyMap<EnvironmentId, boolean>>(
    () => new Map(),
  );
  const selectedPeers = new Set(
    peerCandidates
      .filter((peer) => peerOverrides.get(peer.environmentId) === true)
      .map((peer) => peer.environmentId),
  );
  const [autoAcceptUpdates, setAutoAcceptUpdates] = useState(false);
  const [showDetail, setShowDetail] = useState(false);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);

  // Never show unslop auto-accept on first install — strictly updates of previously approved skills.
  const showAutoAcceptOption =
    approval.ns === "skill" && approval.isUpdate && approval.canAutoAcceptUpdates;

  const togglePeer = (peerEnvId: EnvironmentId, checked: boolean) => {
    setPeerOverrides((prev) => {
      const next = new Map(prev);
      next.set(peerEnvId, checked);
      return next;
    });
  };

  const handleApprove = async () => {
    setBusy("approve");
    const targetIds: ReadonlyArray<EnvironmentId> = Array.from(
      new Set<EnvironmentId>([environmentId, ...selectedPeers]),
    );
    const failedLabels: string[] = [];

    for (const targetId of targetIds) {
      if (onApproveOverride) {
        const ok = await onApproveOverride({
          environmentId: targetId,
          ns: approval.ns,
          key: approval.key,
          execHash: approval.execHash,
        });
        if (!ok) {
          failedLabels.push(
            targetId === environmentId
              ? machineLabel
              : (peerCandidates.find((peer) => peer.environmentId === targetId)?.label ?? targetId),
          );
        }
      } else {
        const result = await approveCommand({
          environmentId: targetId,
          input: {
            ns: approval.ns,
            key: approval.key,
            execHash: approval.execHash,
          },
        });
        if (result._tag !== "Success") {
          failedLabels.push(
            targetId === environmentId
              ? machineLabel
              : (peerCandidates.find((peer) => peer.environmentId === targetId)?.label ?? targetId),
          );
        }
      }
    }

    let trustFailed = false;
    if (showAutoAcceptOption && autoAcceptUpdates && failedLabels.length === 0) {
      if (onTrustSkillOriginOverride) {
        const trustOk = await onTrustSkillOriginOverride({
          environmentId,
          skillSlug: approval.key,
          originMemberId: approval.originMemberId,
          enabled: true,
        });
        trustFailed = !trustOk;
      } else {
        const trustResult = await trustSkillCommand({
          environmentId,
          input: {
            skillSlug: approval.key,
            originMemberId: approval.originMemberId,
            enabled: true,
          },
        });
        trustFailed = trustResult._tag !== "Success";
      }
    }

    setBusy(null);
    if (failedLabels.length > 0) {
      toastManager.add({
        type: "error",
        title: gt`Approval failed`,
        description: gt`Could not approve on ${{ machines: failedLabels.join(", ") }}.`,
      });
    } else if (trustFailed) {
      toastManager.add({
        type: "warning",
        title: gt`Approved ${{ item: approval.key }}, but auto-accept could not be enabled`,
        description: gt`Future updates will still ask for approval on ${{ machine: machineLabel }}.`,
      });
    } else {
      toastManager.add({
        type: "success",
        title: gt`Approved ${{ item: approval.key }}`,
      });
    }
  };

  const handleReject = async () => {
    setBusy("reject");
    const targetIds: ReadonlyArray<EnvironmentId> = Array.from(
      new Set<EnvironmentId>([environmentId, ...selectedPeers]),
    );
    let anyFailed = false;
    for (const targetId of targetIds) {
      if (onRejectOverride) {
        const ok = await onRejectOverride({
          environmentId: targetId,
          ns: approval.ns,
          key: approval.key,
        });
        if (!ok) anyFailed = true;
      } else {
        const result = await rejectCommand({
          environmentId: targetId,
          input: { ns: approval.ns, key: approval.key, execHash: approval.execHash },
        });
        if (result._tag !== "Success") anyFailed = true;
      }
    }
    setBusy(null);
    if (anyFailed) {
      toastManager.add({
        type: "error",
        title: gt`Could not reject ${{ item: approval.key }}`,
      });
    }
  };

  const approveDisabled = busy !== null || (!onApproveOverride && !canApprove);
  const rejectDisabled = busy !== null || (!onRejectOverride && !canReject);

  return (
    <article
      data-slot="approval-card"
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 shadow-raised"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge size="sm" variant="outline">
              {namespaceLabel(approval.ns, gt)}
            </Badge>
            {approval.isUpdate ? (
              <Badge size="sm" variant="info">
                <T>Update</T>
              </Badge>
            ) : (
              <Badge size="sm" variant="secondary">
                <T>New</T>
              </Badge>
            )}
            <span className="font-mono text-xs font-medium text-foreground break-all">
              {approval.key}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            <T>
              From <Var>{approval.originLabel}</Var>
            </T>
          </p>
        </div>
        {approval.detail ? (
          <Button size="xs" variant="ghost" onClick={() => setShowDetail((current) => !current)}>
            {showDetail ? <T>Hide preview</T> : <T>Inspect diff</T>}
          </Button>
        ) : null}
      </div>

      <p className="text-sm text-foreground">{approval.summary}</p>

      {approval.targetUrls.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground/80">
            <T>Endpoints:</T>
          </span>
          {approval.targetUrls.map((url) => (
            <code
              key={url}
              className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-2xs break-all text-foreground"
            >
              {url}
            </code>
          ))}
        </div>
      ) : null}

      {approval.secretNames.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <KeyRoundIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="font-medium text-foreground/80">
            <T>Referenced secrets:</T>
          </span>
          <span className="font-mono text-2xs text-foreground">
            {approval.secretNames.join(", ")}
          </span>
        </div>
      ) : null}

      {approval.warnings.length > 0 ? (
        <Alert variant="warning" size="compact">
          <AlertTitle>
            <T>Review warnings</T>
          </AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-0.5 ps-4">
              {approval.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {showDetail && approval.detail ? (
        <pre className="max-h-56 overflow-auto rounded-md border border-border bg-muted/30 p-2.5 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-foreground">
          {approval.detail}
        </pre>
      ) : null}

      {approval.requiredScopes.length > 0 ? (
        <p className="text-2xs text-muted-foreground">
          <T>
            Requires scopes: <Var>{approval.requiredScopes.join(", ")}</Var>
          </T>
        </p>
      ) : null}

      {peerCandidates.length > 0 ? (
        <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/20 px-3 py-2">
          <span className="text-xs font-medium text-foreground">
            <T>Also enable on:</T>
          </span>
          <div className="flex flex-wrap gap-3">
            {peerCandidates.map((peer) => (
              <PeerApprovalCheckbox
                key={peer.environmentId}
                primaryEnvironmentId={environmentId}
                peer={peer}
                approval={approval}
                checked={selectedPeers.has(peer.environmentId)}
                busy={busy !== null}
                bypassPermission={onApproveOverride !== undefined}
                onToggle={togglePeer}
              />
            ))}
          </div>
        </div>
      ) : null}

      {showAutoAcceptOption ? (
        <div className="flex flex-col gap-1.5 rounded-md border border-border bg-warning/6 px-3 py-2">
          <label
            htmlFor={`auto-accept-${environmentId}-${approval.key}`}
            className="flex cursor-pointer items-start gap-2 text-xs text-foreground"
          >
            <Checkbox
              id={`auto-accept-${environmentId}-${approval.key}`}
              checked={autoAcceptUpdates}
              disabled={busy !== null || (!onTrustSkillOriginOverride && !canTrustSkill)}
              onCheckedChange={(next) => setAutoAcceptUpdates(next === true)}
            />
            <span className="space-y-0.5">
              <span className="block font-medium">
                {gt`Automatically accept future updates to ${{ skill: approval.key }} from ${{ machine: approval.originLabel }}`}
              </span>
              <span className="block text-muted-foreground">
                {gt`Allows any process that can write to ${{ machine: approval.originLabel }}'s skills folder to automatically update instructions/commands for agents on this machine.`}
              </span>
            </span>
          </label>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button
          size="sm"
          variant="ghost"
          disabled={rejectDisabled}
          onClick={() => void handleReject()}
        >
          {busy === "reject" ? <Spinner size="sm" /> : <XIcon className="size-3.5" />}
          {selectedPeers.size > 0 ? (
            <T>
              Reject on <Var>{selectedPeers.size + 1}</Var> machines
            </T>
          ) : (
            <T>Reject</T>
          )}
        </Button>
        <Button size="sm" disabled={approveDisabled} onClick={() => void handleApprove()}>
          {busy === "approve" ? <Spinner size="sm" /> : <CheckIcon className="size-3.5" />}
          {selectedPeers.size > 0 ? (
            <T>
              Approve on <Var>{selectedPeers.size + 1}</Var> machines
            </T>
          ) : (
            <T>Approve</T>
          )}
        </Button>
      </div>
    </article>
  );
}

function AttentionNoticeCard({
  environmentId,
  machineLabel,
  item,
  onNavigateAway,
  onDiscardFutureOverride,
}: {
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string;
  readonly item: ProfileSyncAttentionItem;
  readonly onNavigateAway?: () => void;
  readonly onDiscardFutureOverride?: NeedsAttentionPanelProps["onDiscardFutureOverride"];
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const canDiscardFuture = useAtomValue(
    profileSyncEnvironment.discardFutureEntry.permissionAtom(environmentId),
  );
  const canResolveDispute = useAtomValue(
    profileSyncEnvironment.resolveDispute.permissionAtom(environmentId),
  );
  const canBindRepo = useAtomValue(profileSyncEnvironment.bindRepo.permissionAtom(environmentId));
  const canClearWorkflowQuarantine = useAtomValue(
    profileSyncEnvironment.clearWorkflowTriggerQuarantine.permissionAtom(environmentId),
  );
  const discardFuture = useAtomCommand(profileSyncEnvironment.discardFutureEntry, {
    reportFailure: false,
  });
  const resolveDispute = useAtomCommand(profileSyncEnvironment.resolveDispute, {
    reportFailure: false,
  });
  const bindRepo = useAtomCommand(profileSyncEnvironment.bindRepo, { reportFailure: false });
  const unlinkRepo = useAtomCommand(profileSyncEnvironment.unlinkRepo, { reportFailure: false });
  const clearWorkflowQuarantine = useAtomCommand(
    profileSyncEnvironment.clearWorkflowTriggerQuarantine,
    { reportFailure: false },
  );
  const [busy, setBusy] = useState(false);

  const jumpTo = (
    to:
      | "/settings/secrets"
      | "/settings/providers"
      | "/settings/plugins"
      | "/settings/instructions"
      | "/settings/sync"
      | "/workflows",
  ) => {
    onNavigateAway?.();
    if (to === "/workflows") {
      void navigate({ to: "/workflows", search: { env: environmentId } });
      return;
    }
    void navigate({ to, search: {} });
  };

  const handleDiscardFuture = async () => {
    setBusy(true);
    let ok = true;
    if (onDiscardFutureOverride) {
      ok = await onDiscardFutureOverride({ environmentId, ns: item.ns, key: item.key });
    } else {
      const result = await discardFuture({
        environmentId,
        input: { ns: item.ns, key: item.key },
      });
      ok = result._tag === "Success";
    }
    setBusy(false);
    if (!ok) {
      toastManager.add({ type: "error", title: gt`Could not discard future-dated entry` });
    }
  };

  const handleDispute = async (decision: "keep" | "remove") => {
    setBusy(true);
    const result = await resolveDispute({
      environmentId,
      input: { targetMemberId: item.key as ProfileMemberId, decision },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      toastManager.add({ type: "error", title: gt`Could not record dispute decision` });
    }
  };

  const handleRepoBind = async (apply: boolean) => {
    const parsed = parseRepoPromptDetail(item.detail);
    if (!parsed.projectId) {
      jumpTo("/settings/sync");
      return;
    }
    setBusy(true);
    const result =
      apply && parsed.repoScopeKey
        ? await bindRepo({
            environmentId,
            input: {
              projectId: parsed.projectId,
              repoScopeKey: parsed.repoScopeKey,
              boundVia: "confirmed",
            },
          })
        : await unlinkRepo({
            environmentId,
            input: { projectId: parsed.projectId },
          });
    setBusy(false);
    if (result._tag !== "Success") {
      toastManager.add({ type: "error", title: gt`Could not update repository binding` });
    }
  };

  const handleClearWorkflowQuarantine = async () => {
    setBusy(true);
    const result = await clearWorkflowQuarantine({ environmentId, input: {} });
    setBusy(false);
    if (result._tag !== "Success") {
      toastManager.add({ type: "error", title: gt`Could not resume workflow triggers` });
    }
  };

  const isWarning =
    item.kind === "future_clock" ||
    item.kind === "clock_ahead" ||
    item.kind === "clock_behind" ||
    item.kind === "duplicate_replica" ||
    item.kind === "mutual_removal" ||
    item.kind === "relay_gap" ||
    item.kind === "workflow_triggers_quarantined";

  return (
    <article
      data-slot="attention-card"
      data-attention-kind={item.kind}
      className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5"
    >
      <div className="flex items-start gap-2.5">
        {item.kind === "future_clock" ||
        item.kind === "clock_ahead" ||
        item.kind === "clock_behind" ? (
          <ClockAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
        ) : item.kind === "secret_provider_locked" || item.kind === "local_secret_missing" ? (
          <LockIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
        ) : item.kind === "repo_bind_prompt" || item.kind === "repo_remote_changed" ? (
          <FolderGit2Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        ) : isWarning ? (
          <TriangleAlertIcon
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-warning-foreground"
          />
        ) : (
          <RefreshCwIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-medium text-foreground">{item.title}</h4>
            {item.activatesAt ? (
              <Badge size="sm" variant="warning">
                <span className="tabular-nums">
                  {gt`Activates in ${{ remaining: formatCountdown(item.activatesAt) }}`}
                </span>
              </Badge>
            ) : null}
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            {item.kind === "repo_bind_prompt" || item.kind === "repo_remote_changed"
              ? (() => {
                  const parsed = parseRepoPromptDetail(item.detail);
                  if (parsed.repoScopeKey) {
                    return item.kind === "repo_remote_changed"
                      ? gt`Remote changed to ${{ repo: parsed.repoScopeKey }}. Confirm to sync repository settings and memory with this key.`
                      : gt`Bind this checkout to ${{ repo: parsed.repoScopeKey }} to share repository settings, instructions, and memory.`;
                  }
                  return item.detail;
                })()
              : item.detail}
          </p>
          {item.kind === "duplicate_replica" ? (
            <p className="text-xs text-muted-foreground">
              <T>
                If you migrated from an older machine that is now retired, open Synced Machines to
                confirm migration. If both copies are live (VM clone), leave the profile on the
                clone and re-enroll it as a separate machine.
              </T>
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {item.kind === "future_clock" ? (
          <Button
            size="xs"
            variant="outline"
            disabled={busy || (!onDiscardFutureOverride && !canDiscardFuture)}
            onClick={() => void handleDiscardFuture()}
          >
            {busy ? <Spinner size="sm" /> : <XIcon className="size-3" />}
            <T>Discard</T>
          </Button>
        ) : null}

        {item.kind === "mutual_removal" ? (
          <>
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canResolveDispute}
              onClick={() => void handleDispute("keep")}
            >
              <T>Keep member</T>
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={busy || !canResolveDispute}
              onClick={() => void handleDispute("remove")}
            >
              <T>Remove member</T>
            </Button>
          </>
        ) : null}

        {item.kind === "secret_provider_locked" || item.kind === "local_secret_missing" ? (
          <Button size="xs" variant="outline" onClick={() => jumpTo("/settings/secrets")}>
            <LockIcon className="size-3" />
            <T>Open Secrets</T>
          </Button>
        ) : null}

        {item.kind === "provider_sign_in" ? (
          <Button size="xs" variant="outline" onClick={() => jumpTo("/settings/providers")}>
            <ExternalLinkIcon className="size-3" />
            <T>
              Sign in on <Var>{machineLabel}</Var>
            </T>
          </Button>
        ) : null}

        {item.kind === "shadowed_native" || item.kind === "too_large" ? (
          <Button size="xs" variant="outline" onClick={() => jumpTo("/settings/plugins")}>
            <T>Inspect plugins</T>
          </Button>
        ) : null}

        {item.kind === "instructions_updated" ? (
          <Button size="xs" variant="outline" onClick={() => jumpTo("/settings/instructions")}>
            <T>Review instructions</T>
          </Button>
        ) : null}

        {item.kind === "repo_bind_prompt" || item.kind === "repo_remote_changed" ? (
          <>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy || !canBindRepo}
              onClick={() => void handleRepoBind(false)}
            >
              <T>Keep isolated</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canBindRepo}
              onClick={() => void handleRepoBind(true)}
            >
              <T>Apply</T>
            </Button>
          </>
        ) : null}

        {item.kind === "duplicate_replica" || item.kind === "relay_gap" ? (
          <Button size="xs" variant="outline" onClick={() => jumpTo("/settings/sync")}>
            <T>Open Synced Machines</T>
          </Button>
        ) : null}

        {item.kind === "workflow_triggers_quarantined" ? (
          <>
            <Button size="xs" variant="ghost" onClick={() => jumpTo("/workflows")}>
              <T>Open Workflows</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canClearWorkflowQuarantine}
              onClick={() => void handleClearWorkflowQuarantine()}
            >
              {busy ? <Spinner size="sm" /> : null}
              <T>Resume triggers</T>
            </Button>
          </>
        ) : null}
      </div>
    </article>
  );
}

const AUTO_APPLIED_HISTORY_INPUT = {
  kind: "settings",
} as const;
const APPROVAL_ROLLBACK_NS_PREFIX = "approval-rollback:";

function AutoAcceptedSkillHistory({
  environmentId,
  machineLabel,
  onTrustSkillOriginOverride,
  onRollbackSkillOverride,
}: {
  readonly environmentId: EnvironmentId;
  readonly machineLabel?: string;
  readonly onTrustSkillOriginOverride?: NeedsAttentionPanelProps["onTrustSkillOriginOverride"];
  readonly onRollbackSkillOverride?: NeedsAttentionPanelProps["onRollbackSkillOverride"];
}) {
  const gt = useGT();
  const messages = useMessages();
  const canReadHistory = useAtomValue(
    profileSyncEnvironment.history.permissionAtom(environmentId, AUTO_APPLIED_HISTORY_INPUT),
  );
  const historyQuery = useEnvironmentQuery(
    canReadHistory
      ? profileSyncEnvironment.history({
          environmentId,
          input: AUTO_APPLIED_HISTORY_INPUT,
        })
      : null,
    messages,
  );
  const canTrustSkill = useAtomValue(
    profileSyncEnvironment.trustSkillOrigin.permissionAtom(environmentId),
  );
  const canRollbackSkill = useAtomValue(
    profileSyncEnvironment.rollbackSkill.permissionAtom(environmentId),
  );
  const trustSkill = useAtomCommand(profileSyncEnvironment.trustSkillOrigin, {
    reportFailure: false,
  });
  const rollbackSkill = useAtomCommand(profileSyncEnvironment.rollbackSkill, {
    reportFailure: false,
  });
  const revertEntry = useAtomCommand(profileSyncEnvironment.revertEntry, {
    reportFailure: false,
  });
  const [busyId, setBusyId] = useState<string | null>(null);

  const records = (historyQuery.data?.settings ?? []).filter(
    (record) => record.ns === "skill-rollback" || record.ns.startsWith(APPROVAL_ROLLBACK_NS_PREFIX),
  );
  if (records.length === 0) return null;

  const handleRevoke = async (skillSlug: string, originMemberId: ProfileMemberId, id: string) => {
    setBusyId(`revoke:${id}`);
    let ok = true;
    if (onTrustSkillOriginOverride) {
      ok = await onTrustSkillOriginOverride({
        environmentId,
        skillSlug,
        originMemberId,
        enabled: false,
      });
    } else {
      const result = await trustSkill({
        environmentId,
        input: { skillSlug, originMemberId, enabled: false },
      });
      ok = result._tag === "Success";
    }
    setBusyId(null);
    if (ok) {
      toastManager.add({
        type: "success",
        title: gt`Revoked auto-accept for ${{ skill: skillSlug }}`,
      });
      historyQuery.refresh();
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not revoke auto-accept for ${{ skill: skillSlug }}`,
      });
    }
  };

  const handleRollback = async (skillSlug: string, id: string) => {
    setBusyId(`rollback:${id}`);
    let ok = true;
    if (onRollbackSkillOverride) {
      ok = await onRollbackSkillOverride({ environmentId, skillSlug });
    } else {
      const result = await rollbackSkill({
        environmentId,
        input: { skillSlug },
      });
      ok = result._tag === "Success";
    }
    setBusyId(null);
    if (ok) {
      toastManager.add({
        type: "success",
        title: gt`Rolled back ${{ skill: skillSlug }}`,
      });
      historyQuery.refresh();
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not roll back ${{ skill: skillSlug }}`,
      });
    }
  };

  const handleRevertGeneric = async (targetNs: string, key: string, id: string) => {
    setBusyId(`revert:${id}`);
    const result = await revertEntry({
      environmentId,
      input: { ns: targetNs, key },
    });
    setBusyId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Reverted ${{ item: describeSyncKey(targetNs, key) }}`,
      });
      historyQuery.refresh();
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not revert ${{ item: describeSyncKey(targetNs, key) }}`,
      });
    }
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
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3.5">
      <h4 className="text-xs font-medium text-muted-foreground">
        {machineLabel ? (
          gt`Recent auto-applied changes on ${{ machine: machineLabel }}`
        ) : (
          <T>Recent auto-applied changes</T>
        )}
      </h4>
      <ul className="divide-y divide-border">
        {records.slice(0, 8).map((record) => {
          const isSkillRollback = record.ns === "skill-rollback";
          const targetNs = isSkillRollback
            ? "skill"
            : record.ns.slice(APPROVAL_ROLLBACK_NS_PREFIX.length);
          const isLatestForTarget = latestIdByTarget.get(`${targetNs}/${record.key}`) === record.id;
          return (
            <li
              key={record.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-mono text-xs font-medium text-foreground truncate">
                    {isSkillRollback ? record.key : describeSyncKey(targetNs, record.key)}
                  </p>
                  <span className="text-2xs text-muted-foreground tabular-nums">
                    {formatRelativeTimeLabel(record.replacedAt, undefined, messages)}
                  </span>
                </div>
                {record.diffSummary ? (
                  <p className="text-xs text-muted-foreground">{record.diffSummary}</p>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                {isSkillRollback ? (
                  <>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busyId !== null || (!onTrustSkillOriginOverride && !canTrustSkill)}
                      onClick={() => void handleRevoke(record.key, record.byMemberId, record.id)}
                    >
                      <T>Revoke auto-accept</T>
                    </Button>
                    {isLatestForTarget ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={
                          busyId !== null || (!onRollbackSkillOverride && !canRollbackSkill)
                        }
                        onClick={() => void handleRollback(record.key, record.id)}
                      >
                        <RotateCcwIcon className="size-3" />
                        <T>Roll back</T>
                      </Button>
                    ) : null}
                  </>
                ) : isLatestForTarget ? (
                  <GenericRevertButton
                    environmentId={environmentId}
                    targetNs={targetNs}
                    entryKey={record.key}
                    disabled={busyId !== null}
                    onRevert={() => void handleRevertGeneric(targetNs, record.key, record.id)}
                  />
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function GenericRevertButton({
  environmentId,
  targetNs,
  entryKey,
  disabled,
  onRevert,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetNs: string;
  readonly entryKey: string;
  readonly disabled: boolean;
  readonly onRevert: () => void;
}) {
  const canRevert = useAtomValue(
    profileSyncEnvironment.revertEntry.permissionAtom(environmentId, {
      ns: targetNs,
      key: entryKey,
    }),
  );
  return (
    <Button size="xs" variant="outline" disabled={disabled || !canRevert} onClick={onRevert}>
      <RotateCcwIcon className="size-3" />
      <T>Revert</T>
    </Button>
  );
}

/** Inline banner surfaced when an unbound project matches an existing synced repoScopeKey. */
export function UnboundRepoSyncBanner({
  environmentId,
  projectId,
  repoScopeKey,
  remoteChanged = false,
  onSettled,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly repoScopeKey: string;
  readonly remoteChanged?: boolean;
  readonly onSettled?: () => void;
}) {
  const gt = useGT();
  const canBind = useAtomValue(profileSyncEnvironment.bindRepo.permissionAtom(environmentId));
  const bindRepo = useAtomCommand(profileSyncEnvironment.bindRepo, { reportFailure: false });
  const unlinkRepo = useAtomCommand(profileSyncEnvironment.unlinkRepo, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  const handleAction = async (apply: boolean) => {
    setBusy(true);
    const result = apply
      ? await bindRepo({
          environmentId,
          input: { projectId, repoScopeKey, boundVia: "confirmed" },
        })
      : await unlinkRepo({
          environmentId,
          input: { projectId },
        });
    setBusy(false);
    if (result._tag === "Success") {
      onSettled?.();
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not update repository binding`,
      });
    }
  };

  return (
    <Alert variant="warning" size="compact">
      <AlertTitle>
        {remoteChanged ? (
          <T>Repository remote changed</T>
        ) : (
          <T>
            This folder claims to be <Var>{repoScopeKey}</Var>
          </T>
        )}
      </AlertTitle>
      <AlertDescription>
        {remoteChanged ? (
          <T>
            The git remote now points to <Var>{repoScopeKey}</Var>. Rebind to use its synced repo
            settings, memory and instructions?
          </T>
        ) : (
          <T>Use synced repo settings, memory & instructions here?</T>
        )}
      </AlertDescription>
      <div className="mt-2 flex items-center gap-2">
        <Button
          size="xs"
          variant="outline"
          disabled={busy || !canBind}
          onClick={() => void handleAction(true)}
        >
          <T>Apply</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy || !canBind}
          onClick={() => void handleAction(false)}
        >
          <T>Keep isolated</T>
        </Button>
      </div>
    </Alert>
  );
}
