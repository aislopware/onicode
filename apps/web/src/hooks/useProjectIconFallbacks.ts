import { useAtomValue } from "@effect/atom-react";
import {
  createProjectIconFallbacksAtom,
  type ProjectGroupingSettings,
} from "@onicode/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@onicode/client-runtime/state/shell";

import { environmentProjects } from "../state/projects";
import { useClientSettings } from "./useSettings";

export const NO_PROJECT_ICON_FALLBACKS: ReadonlyArray<never> = [];

const projectIconFallbacksAtom = createProjectIconFallbacksAtom(environmentProjects.projectsAtom);

function useProjectGroupingSettings(): ProjectGroupingSettings {
  const sidebarProjectGroupingMode = useClientSettings(
    (settings) => settings.sidebarProjectGroupingMode,
  );
  const sidebarProjectGroupingOverrides = useClientSettings(
    (settings) => settings.sidebarProjectGroupingOverrides,
  );
  return { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides };
}

/** The grouped members each project borrows an icon from, keyed `environmentId:projectId`. */
export function useProjectIconFallbacksByKey(): ReadonlyMap<
  string,
  ReadonlyArray<EnvironmentProject>
> {
  const settings = useProjectGroupingSettings();
  return useAtomValue(projectIconFallbacksAtom(settings));
}

/** One project's entry, re-rendering only when it changes. */
export function useProjectIconFallbacks(
  project: Pick<EnvironmentProject, "environmentId" | "id"> | null,
): ReadonlyArray<EnvironmentProject> {
  const settings = useProjectGroupingSettings();
  const key = project === null ? null : `${project.environmentId}:${project.id}`;
  return useAtomValue(projectIconFallbacksAtom(settings), (fallbacks) =>
    key === null ? NO_PROJECT_ICON_FALLBACKS : (fallbacks.get(key) ?? NO_PROJECT_ICON_FALLBACKS),
  );
}
