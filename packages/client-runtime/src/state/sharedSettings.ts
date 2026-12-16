import type {
  CodexMcpToolApproval,
  EnvironmentId,
  ProfileId,
  ProjectId,
  ServerSettings,
  ServerSettingsPatch,
} from "@onicode/contracts";
import { isModelSelectionProviderEnabled } from "@onicode/shared/serverSettings";
import * as Struct from "effect/Struct";
import { msg } from "gt-i18n";

import type { ProjectGroup } from "./projectGrouping.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

const SHARED_SERVER_SETTING_KEYS = [
  "continueThreadsAfterServerUpdate",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "newWorktreesStartFromOrigin",
  "sourceControlWritingStyle",
  "textGenerationModelSelection",
] as const satisfies ReadonlyArray<keyof ServerSettings & keyof ServerSettingsPatch>;

const SHARED_KEY_SET = new Set<string>(SHARED_SERVER_SETTING_KEYS);

export function splitSharedServerPatch(patch: ServerSettingsPatch): {
  sharedPatch: ServerSettingsPatch;
  localPatch: ServerSettingsPatch;
} {
  const sharedPatch: Record<string, unknown> = {};
  const localPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SHARED_KEY_SET.has(key)) {
      sharedPatch[key] = value;
    } else {
      localPatch[key] = value;
    }
  }
  return {
    sharedPatch: sharedPatch as ServerSettingsPatch,
    localPatch: localPatch as ServerSettingsPatch,
  };
}

export function filterSharedServerPatch(
  patch: ServerSettingsPatch,
  settings?: ServerSettings,
  sourceSettings = settings,
  targetIsSource = false,
): ServerSettingsPatch {
  const instanceId =
    patch.textGenerationModelSelection?.instanceId ??
    sourceSettings?.textGenerationModelSelection.instanceId;
  if (
    !targetIsSource &&
    patch.textGenerationModelSelection &&
    (!settings ||
      (instanceId !== undefined &&
        (sourceSettings?.providerInstances[instanceId]?.driver ?? instanceId) !==
          (settings.providerInstances[instanceId]?.driver ?? instanceId)) ||
      !isModelSelectionProviderEnabled(settings, {
        ...settings.textGenerationModelSelection,
        ...patch.textGenerationModelSelection,
      }))
  ) {
    patch = Struct.omit(patch, ["textGenerationModelSelection"]);
  }
  return settings ? patch : Struct.omit(patch, ["continueThreadsAfterServerUpdate"]);
}

export function supportsSharedSettingsSync(environment: {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

export interface SharedSettingsProfileTarget {
  readonly environmentId?: EnvironmentId;
  readonly profileId?: ProfileId | null;
  readonly serverConfig?: { readonly profileId?: ProfileId | null } | null;
}

/**
 * Resolves the active Sync Profile ID for an environment, preferring the live status map when
 * present so mid-session joins and leaves take effect before `serverConfig` refreshes.
 */
export function environmentProfileIdOf(
  target: SharedSettingsProfileTarget | null | undefined,
  profileIdByEnvironment?: ReadonlyMap<EnvironmentId, ProfileId | null>,
): ProfileId | null {
  if (target == null) return null;
  if (
    target.environmentId !== undefined &&
    profileIdByEnvironment !== undefined &&
    profileIdByEnvironment.has(target.environmentId)
  ) {
    return profileIdByEnvironment.get(target.environmentId) ?? null;
  }
  return target.profileId ?? target.serverConfig?.profileId ?? null;
}

/** Whether two environments belong to the same Sync Profile (server-to-server ledger owns their sync). */
export function shareSameSyncProfile(
  source: SharedSettingsProfileTarget | null | undefined,
  target: SharedSettingsProfileTarget | null | undefined,
  profileIdByEnvironment?: ReadonlyMap<EnvironmentId, ProfileId | null>,
): boolean {
  const sourceProfileId = environmentProfileIdOf(source, profileIdByEnvironment);
  if (sourceProfileId === null) return false;
  return sourceProfileId === environmentProfileIdOf(target, profileIdByEnvironment);
}

/**
 * Filters environments eligible for legacy client-side `sharedSettings` fan-out from `source`.
 * Keeps `source` itself so its write lands locally (and publishes into the profile ledger), while
 * skipping other environments sharing `source`'s non-null `profileId`.
 */
export function filterLegacySharedSettingsTargets<
  T extends SharedSettingsProfileTarget & {
    readonly connection: { readonly phase: EnvironmentConnectionPhase };
    readonly serverConfig: ({ readonly profileId?: ProfileId | null } & object) | null;
  },
>(
  environments: ReadonlyArray<T>,
  source: SharedSettingsProfileTarget | null | undefined,
  profileIdByEnvironment?: ReadonlyMap<EnvironmentId, ProfileId | null>,
): ReadonlyArray<T> {
  return environments.filter((environment) => {
    if (!supportsSharedSettingsSync(environment)) return false;
    if (
      source != null &&
      (environment === source ||
        (source.environmentId !== undefined && environment.environmentId === source.environmentId))
    ) {
      return true;
    }
    return !shareSameSyncProfile(source, environment, profileIdByEnvironment);
  });
}

export const ONICODE_TOOLS_TITLE = msg("Onicode tools");
export const alwaysAllowedCount = (count: number) => msg`${{ count }} always allowed`;

export function projectToolApprovals(
  targets: readonly {
    readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly projectId: ProjectId | null;
    readonly settings: ServerSettings;
  }[],
  groups: readonly ProjectGroup[],
) {
  return targets.flatMap(({ environment, projectId, settings }) =>
    settings.codexMcpToolApprovals
      .filter((approval) => projectId === null || approval.projectId === projectId)
      .map((approval) => {
        const group = groups.find(({ members }) =>
          members.some(
            ({ project }) =>
              project.environmentId === environment.environmentId &&
              project.id === approval.projectId,
          ),
        );
        const local = group?.members.filter(
          ({ project }) => project.environmentId === environment.environmentId,
        );
        const checkout =
          local && local.length > 1
            ? local.find(({ project }) => project.id === approval.projectId)?.project.workspaceRoot
            : group?.label;
        const provider =
          settings.providerInstances[approval.instanceId]?.displayName ??
          (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
        return {
          approval,
          environmentId: environment.environmentId,
          detail: [checkout ?? approval.projectId, provider, environment.label].join(" · "),
        };
      }),
  );
}

// Only revoke grants the user could see, even if another device saves one during the reset.
export function revokeToolApprovalWrites(
  entries: readonly {
    readonly environmentId: EnvironmentId;
    readonly approval: CodexMcpToolApproval;
  }[],
) {
  const byEnvironment = new Map<EnvironmentId, CodexMcpToolApproval[]>();
  for (const { environmentId, approval } of entries) {
    const approvals = byEnvironment.get(environmentId) ?? [];
    approvals.push(approval);
    byEnvironment.set(environmentId, approvals);
  }
  return Array.from(byEnvironment, ([environmentId, approvals]) => ({
    environmentId,
    patch: { revokeCodexMcpToolApprovals: approvals },
  }));
}
