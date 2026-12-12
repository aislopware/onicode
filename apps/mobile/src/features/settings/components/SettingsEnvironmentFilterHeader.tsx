import { useAtomValue } from "@effect/atom-react";
import { useGT, plural, part } from "gt-react-native";
import { resolveEnvironmentMachineKind } from "@onicode/contracts";

import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../../components/EnvironmentMachineSymbol";
import { offersProfileSync, profileSyncEnvironment } from "../../../state/profileSync";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "../settings-environment-filter";

/** The settings scope filter, as an `AppBar` menu. Collapses synced machines into their Sync Profile. */
export function useSettingsEnvironmentMenu(): AppBarMenu {
  const gt = useGT();
  const {
    availableTargets,
    selectedTargets,
    selectedIds,
    selectAll,
    toggleEnvironment,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
  } = useSettingsEnvironmentFilter();

  const syncCapableIds = availableTargets
    .filter((entry) => offersProfileSync(entry.serverConfig))
    .map((entry) => entry.environmentId);
  const profileInfoMap = useAtomValue(
    profileSyncEnvironment.environmentProfileInfoMapAtom(syncCapableIds),
  );

  const syncedByProfile = new Map<
    string,
    { readonly profileName: string | null; readonly targets: SettingsTarget[] }
  >();
  const standaloneTargets: SettingsTarget[] = [];
  for (const entry of availableTargets) {
    const info = profileInfoMap.get(entry.environmentId);
    const pid = info !== undefined ? info.profileId : (entry.serverConfig.profileId ?? null);
    if (pid !== null) {
      const existing = syncedByProfile.get(pid);
      if (existing) {
        existing.targets.push(entry);
      } else {
        syncedByProfile.set(pid, { profileName: info?.profileName ?? null, targets: [entry] });
      }
    } else {
      standaloneTargets.push(entry);
    }
  }

  const allInSingleProfile = syncedByProfile.size === 1 && standaloneTargets.length === 0;
  const singleProfile = allInSingleProfile ? Array.from(syncedByProfile.values())[0]! : null;
  const singleProfileLabel = singleProfile?.profileName ?? gt`Shared profile`;

  return {
    title: gt`Filter settings environments and projects`,
    icon:
      selectedIds === null && selectedProjectKey === null
        ? "line.3.horizontal.decrease"
        : "line.3.horizontal.decrease.circle.fill",
    items: [
      {
        id: "environments",
        title:
          allInSingleProfile && selectedIds === null
            ? gt`${{ profile: singleProfileLabel }} (${{ count: singleProfile!.targets.length }})`
            : selectedIds === null
              ? gt`All environments`
              : gt`${plural(
                  { count: selectedTargets.length },
                  {
                    one: part`${{ count: selectedTargets.length }} environment`,
                    other: part`${{ count: selectedTargets.length }} environments`,
                  },
                )}`,
        items: allInSingleProfile
          ? [
              {
                id: "all",
                title: singleProfileLabel,
                subtitle: singleProfile!.targets.map((entry) => entry.label).join(" · "),
                selected: true,
                onPress: selectAll,
              },
            ]
          : [
              {
                id: "all",
                title:
                  syncedByProfile.size === 1
                    ? gt`Synced profile & standalone machines`
                    : gt`All connected environments`,
                selected: selectedIds === null,
                onPress: selectAll,
              },
              // When there is a single active sync profile, hide individual synced machines so
              // they don't appear as separate per-machine profiles; multi-profile fleets stay selectable.
              ...(syncedByProfile.size === 1 ? standaloneTargets : availableTargets).map(
                (entry) => ({
                  id: `environment:${entry.environmentId}`,
                  title: entry.label,
                  icon: ENVIRONMENT_MACHINE_SYMBOLS[
                    resolveEnvironmentMachineKind(entry.serverConfig)
                  ],
                  subtitle: entry.displayUrl ?? undefined,
                  selected: selectedIds === null || selectedIds.has(entry.environmentId),
                  onPress: () => toggleEnvironment(entry.environmentId),
                }),
              ),
            ],
      },
      {
        id: "projects",
        title:
          selectableProjectGroups.find((group) => group.key === selectedProjectKey)?.label ??
          (selectedProjectKey === null ? gt`All projects` : gt`Unavailable project`),
        items: [
          {
            id: "project:all",
            title: gt`All projects`,
            selected: selectedProjectKey === null,
            onPress: () => selectProject(null),
          },
          ...selectableProjectGroups.map((group) => ({
            id: `project:${group.key}`,
            title: group.archived ? gt`${{ project: group.label }} · Archived` : group.label,
            selected: selectedProjectKey === group.key,
            onPress: () => selectProject(group.key),
          })),
        ],
      },
    ],
  };
}
