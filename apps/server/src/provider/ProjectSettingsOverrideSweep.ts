import * as NodeUtil from "node:util";

import {
  type ProjectId,
  ProjectSettingsOverrides,
  type ServerSettingsPatch,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Settings from "../serverSettings.ts";

const KEPT_ON_DELETE: ReadonlySet<string> = new Set(["worktreeCleanup", "providerInstances"]);
// Unset by name in the stored entry: the entry settings reads return has policy locks laid over
// it, so its keys don't tell what is stored. Keys a newer version wrote stay; this one can't judge them.
const CLEARED_ON_DELETE = Object.keys(ProjectSettingsOverrides.fields).filter(
  (key) => !KEPT_ON_DELETE.has(key),
);

/** A deleted project keeps only its worktree cleanup policy, for threads deleted after it. */
const keptOnDelete = (entry: ProjectSettingsOverrides | undefined) =>
  entry?.worktreeCleanup === undefined
    ? null
    : { worktreeCleanup: entry.worktreeCleanup, providerInstances: {} };

const clearPatch = (
  projectId: string,
  kept: ReturnType<typeof keptOnDelete>,
): {
  readonly projectSettingsOverrides?: Record<string, null>;
  readonly projectSettingsOverrideKeys?: NonNullable<
    ServerSettingsPatch["projectSettingsOverrideKeys"]
  >;
} =>
  kept === null
    ? { projectSettingsOverrides: { [projectId]: null } }
    : { projectSettingsOverrideKeys: { [projectId]: { set: kept, unset: CLEARED_ON_DELETE } } };

export function deletedProjectOverridePatch(
  projectId: ProjectId,
  entry: ProjectSettingsOverrides | undefined,
): ServerSettingsPatch {
  return clearPatch(projectId, keptOnDelete(entry));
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
      const kept = project ? keptOnDelete(entry) : null;
      if (NodeUtil.isDeepStrictEqual(entry, kept)) return [];
      return [clearPatch(projectId, kept)];
    },
  );
  if (patches.length === 0) return;

  yield* serverSettings.updateSettings({
    projectSettingsOverrides: Object.fromEntries(
      patches.flatMap((patch) => Object.entries(patch.projectSettingsOverrides ?? {})),
    ),
    projectSettingsOverrideKeys: Object.fromEntries(
      patches.flatMap((patch) => Object.entries(patch.projectSettingsOverrideKeys ?? {})),
    ),
  });
}).pipe(
  Effect.asVoid,
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to sweep orphaned project settings overrides.", cause),
  ),
);
