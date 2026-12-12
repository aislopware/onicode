import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@onicode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { KeyRoundIcon, LayersIcon, ShieldCheckIcon } from "~/icons";

import type { EnvironmentPresentation } from "../../state/environments";
import {
  offersProfileSync,
  profileSyncEnvironment,
  useProfileSyncAttentionSummary,
} from "../../state/profileSync";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { groupPendingApprovalsAcrossMachines } from "./SyncedMachinesSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * Compact profile-sync status strip for settings pages that display shared synced configuration
 * alongside per-machine runtime/CLI/unlock status (Providers, Tools/MCP, Secrets, Skills, Plugins).
 * Lets users inspect per-machine runtime state in place without exposing confusing per-machine profiles.
 */
export function SyncedProfileStatusBar({
  selectedEnvironmentId,
  onSelectEnvironmentId,
  approvalNamespaces,
  showCredentialsSynced = false,
  runtimeSelectorLabel,
}: {
  readonly selectedEnvironmentId: EnvironmentId;
  readonly onSelectEnvironmentId?: (environmentId: EnvironmentId) => void;
  readonly approvalNamespaces?: ReadonlyArray<string>;
  readonly showCredentialsSynced?: boolean;
  readonly runtimeSelectorLabel?: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { scope, connectedEnvironments } = useSettingsScope();
  const attentionSummary = useProfileSyncAttentionSummary();

  const syncEnvs = connectedEnvironments.filter((env) => offersProfileSync(env.serverConfig));
  const profileInfoMap = useAtomValue(
    profileSyncEnvironment.environmentProfileInfoMapAtom(syncEnvs.map((env) => env.environmentId)),
  );
  const profileIdOf = (env: EnvironmentPresentation): string | null => {
    const info = profileInfoMap.get(env.environmentId);
    const pid = info !== undefined ? info.profileId : (env.serverConfig?.profileId ?? null);
    return pid !== null ? String(pid) : null;
  };
  const selectedEnv = syncEnvs.find((env) => env.environmentId === selectedEnvironmentId);
  const selectedProfileId = selectedEnv !== undefined ? profileIdOf(selectedEnv) : null;

  const syncedEnvs: EnvironmentPresentation[] = [];
  let profileName: string | null = null;
  let credentialSyncEnabled = false;
  if (selectedProfileId !== null) {
    for (const env of syncEnvs) {
      if (profileIdOf(env) !== selectedProfileId) continue;
      syncedEnvs.push(env);
      const info = profileInfoMap.get(env.environmentId);
      if (profileName === null && info?.profileName) {
        profileName = info.profileName;
      }
      if (info !== undefined && info.syncCredentials === true) {
        credentialSyncEnabled = true;
      }
    }
  }

  // Only show when viewing the unified profile scope and the active machine belongs to a
  // multi-machine profile; runtime choices, label, and credential state stay scoped to that profile.
  if (scope.kind !== "all" || selectedProfileId === null || syncedEnvs.length < 2) {
    return null;
  }

  const profileEnvIds = new Set(syncedEnvs.map((env) => env.environmentId));
  const nsSet = approvalNamespaces ? new Set(approvalNamespaces) : null;
  const filteredBuckets = attentionSummary.buckets
    .filter((bucket) => profileEnvIds.has(bucket.environmentId))
    .map((bucket) => ({
      environmentId: bucket.environmentId,
      label: bucket.label,
      approvals:
        nsSet === null
          ? bucket.approvals
          : bucket.approvals.filter((approval) => nsSet.has(approval.ns)),
    }));
  const relevantPendingCount = groupPendingApprovalsAcrossMachines(filteredBuckets).length;

  return (
    <div
      data-slot="synced-profile-status-bar"
      className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-card px-3.5 py-2.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <LayersIcon aria-hidden className="size-3.5 shrink-0 text-foreground/70" />
        <span className="font-medium text-foreground">
          {profileName
            ? gt`Synced across ${{ profile: profileName }}`
            : gt`Synced across ${{ count: syncedEnvs.length }} machines`}
        </span>
        {showCredentialsSynced && credentialSyncEnabled ? (
          <Badge size="sm" variant="secondary">
            <KeyRoundIcon aria-hidden className="size-3" />
            <T>Credentials synced</T>
          </Badge>
        ) : null}
        {relevantPendingCount > 0 ? (
          <Button
            size="xs"
            variant="warning-outline"
            onClick={() => void navigate({ to: "/settings/sync", search: { tab: "attention" } })}
          >
            <ShieldCheckIcon aria-hidden className="size-3" />
            <span className="tabular-nums">
              <T>
                <Var>{relevantPendingCount}</Var> pending approval
              </T>
            </span>
          </Button>
        ) : null}
      </div>

      {onSelectEnvironmentId ? (
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-2xs text-muted-foreground">
            {runtimeSelectorLabel ?? gt`Machine status:`}
          </span>
          <ToggleGroup
            aria-label={runtimeSelectorLabel ?? gt`Machine status`}
            variant="segmented"
            size="xs"
            value={[selectedEnvironmentId]}
            onValueChange={(values) => {
              const next = values[0];
              if (typeof next === "string") {
                onSelectEnvironmentId(next as EnvironmentId);
              }
            }}
          >
            {syncedEnvs.map((env) => (
              <Toggle key={env.environmentId} value={env.environmentId}>
                <span className="max-w-32 truncate">{env.label}</span>
              </Toggle>
            ))}
          </ToggleGroup>
        </div>
      ) : null}
    </div>
  );
}
