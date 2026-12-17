import { useAtomValue } from "@effect/atom-react";
import { createProjectIconFallbacksAtom } from "@onicode/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@onicode/client-runtime/state/shell";
import type { SidebarProjectGroupingMode } from "@onicode/contracts";

import { environmentProjects } from "./projects";

export const NO_PROJECT_ICON_FALLBACKS: ReadonlyArray<EnvironmentProject> = [];

export const projectIconFallbacksAtom = createProjectIconFallbacksAtom(
  environmentProjects.projectsAtom,
);

/**
 * The grouped members each project borrows an icon from, across every environment so an
 * environment filter keeps a checkout's siblings on other machines. Keyed `environmentId:projectId`.
 */
export function useProjectIconFallbacksByKey(
  projectGroupingMode: SidebarProjectGroupingMode,
): ReadonlyMap<string, ReadonlyArray<EnvironmentProject>> {
  return useAtomValue(
    projectIconFallbacksAtom({
      sidebarProjectGroupingMode: projectGroupingMode,
      sidebarProjectGroupingOverrides: {},
    }),
  );
}
