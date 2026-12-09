import {
  filterLegacySharedSettingsTargets,
  shareSameSyncProfile,
  type SharedSettingsProfileTarget,
} from "@onicode/client-runtime/state/shared-settings";
import type { EnvironmentId, ProfileId, ProjectId, ServerSettings } from "@onicode/contracts";

export type AutoSettleSettings = Pick<
  ServerSettings,
  "sidebarAutoSettleAfterDays" | "sidebarAutoSettleOnMerge"
>;

export interface AutoSettleSyncTarget extends SharedSettingsProfileTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null;
  readonly label: string;
  readonly settings: AutoSettleSettings | null;
}

export interface AutoSettleSyncReference extends SharedSettingsProfileTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null;
  readonly settings: AutoSettleSettings;
}

/** Filters legacy client-side auto-settle fan-out targets to skip peers in the same Sync Profile. */
export const filterLegacyAutoSettleTargets = filterLegacySharedSettingsTargets;

export function planAutoSettleSettingsSync(
  reference: AutoSettleSyncReference,
  targets: readonly AutoSettleSyncTarget[],
  profileIdByEnvironment?: ReadonlyMap<EnvironmentId, ProfileId | null>,
  options?: { readonly projectSelected?: boolean },
) {
  const patch: AutoSettleSettings = {
    sidebarAutoSettleAfterDays: reference.settings.sidebarAutoSettleAfterDays,
    sidebarAutoSettleOnMerge: reference.settings.sidebarAutoSettleOnMerge,
  };
  const projectSelected = options?.projectSelected ?? reference.projectId != null;
  const mismatches = targets.filter(
    (target) =>
      (target.environmentId !== reference.environmentId ||
        target.projectId !== reference.projectId) &&
      (projectSelected ||
        target.projectId != null ||
        !(
          target.environmentId !== reference.environmentId &&
          shareSameSyncProfile(reference, target, profileIdByEnvironment)
        )) &&
      target.settings !== null &&
      (target.settings.sidebarAutoSettleAfterDays !== patch.sidebarAutoSettleAfterDays ||
        target.settings.sidebarAutoSettleOnMerge !== patch.sidebarAutoSettleOnMerge),
  );
  return { patch, mismatches };
}
