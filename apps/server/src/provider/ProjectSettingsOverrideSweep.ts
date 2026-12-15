import {
  type ProjectId,
  ProjectSettingsOverrides,
  type ServerSettingsPatch,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Settings from "../serverSettings.ts";

const KEPT_ON_DELETE: ReadonlySet<string> = new Set(["worktreeCleanup"]);
// Unset by name in the stored entry: the entry settings reads return has policy locks laid over
// it, so its keys don't tell what is stored. Keys a newer version wrote stay; this one can't judge them.
const CLEARED_ON_DELETE = Object.keys(ProjectSettingsOverrides.fields).filter(
  (key) => !KEPT_ON_DELETE.has(key),
);

/**
 * A deleted project keeps only its worktree cleanup policy, for threads deleted after it. Null
 * when nothing is left to clear: `onlyIfHeld` skips an entry whose read shows no other key, though
 * a lock can hide one it holds.
 */
function clearPatch(
  projectId: string,
  entry: ProjectSettingsOverrides | undefined,
  project: "deleted" | "missing",
  onlyIfHeld: boolean,
): ServerSettingsPatch | null {
  if (entry === undefined) return null;
  if (project === "missing" || entry.worktreeCleanup === undefined) {
    return { projectSettingsOverrides: { [projectId]: null } };
  }
  return !onlyIfHeld || CLEARED_ON_DELETE.some((key) => Object.hasOwn(entry, key))
    ? { projectSettingsOverrideKeys: { [projectId]: { unset: CLEARED_ON_DELETE } } }
    : null;
}

/** Clears what the entry may hold: a delete happens once, so a write that finds nothing is cheap. */
export function deletedProjectOverridePatch(
  projectId: ProjectId,
  entry: ProjectSettingsOverrides | undefined,
): ServerSettingsPatch | null {
  return clearPatch(projectId, entry, "deleted", false);
}

export const sweep = Effect.gen(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;

  const settings = yield* serverSettings.getSettings;
  const projects = yield* projectStore.list({ includeDeleted: true });
  const projectsById = new Map<string, ProjectStore.ProjectRow>(
    projects.map((project) => [project.projectId, project]),
  );

  const patches = Object.entries(settings.projectSettingsOverrides).flatMap(
    ([projectId, entry]) => {
      const project = projectsById.get(projectId);
      if (project?.deletedAt === null) return [];
      // Every start sweeps, so it rewrites only an entry that shows something to clear.
      const patch = clearPatch(projectId, entry, project ? "deleted" : "missing", true);
      return patch === null ? [] : [patch];
    },
  );
  if (patches.length === 0) return;

  yield* serverSettings.updateSettings(
    {
      projectSettingsOverrides: Object.fromEntries(
        patches.flatMap((patch) => Object.entries(patch.projectSettingsOverrides ?? {})),
      ),
      projectSettingsOverrideKeys: Object.fromEntries(
        patches.flatMap((patch) => Object.entries(patch.projectSettingsOverrideKeys ?? {})),
      ),
    },
    { origin: "internal" },
  );
}).pipe(
  Effect.asVoid,
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to sweep orphaned project settings overrides.", cause),
  ),
);
