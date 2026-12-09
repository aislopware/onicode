import { useAtomValue } from "@effect/atom-react";
import { parseScopedProjectKey, scopedProjectKey } from "@onicode/client-runtime/environment";
import type {
  EnvironmentId,
  ProjectCloneSnapshot,
  ProjectId,
  ScopedProjectRef,
} from "@onicode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { serverEnvironment } from "./server";
import { sourceControlEnvironment } from "./sourceControl";

/** pending means the clone stream has not loaded; treating it as absent would briefly enable Start. */
export type ProjectCloneState = ProjectCloneSnapshot | "pending" | null;

const EMPTY_CLONES: ReadonlyArray<ProjectCloneSnapshot> = [];
const EMPTY_CLONE_LIST_ATOM = Atom.make<ReadonlyArray<ProjectCloneSnapshot>>(EMPTY_CLONES).pipe(
  Atom.withLabel("mobile-project-clone-list:empty"),
);
const EMPTY_CLONE_ATOM = Atom.make<ProjectCloneState>(null).pipe(
  Atom.withLabel("mobile-project-clone:empty"),
);

const environmentProjectClonesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProjectCloneSnapshot> | "pending" => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (!config) return EMPTY_CLONES;
    const result = get(sourceControlEnvironment.projectClones({ environmentId, input: {} }));
    // On subscription failure, let server dispatch guards decide rather than blocking Start until reconnect.
    if (result._tag === "Failure") return EMPTY_CLONES;
    return AsyncResult.getOrElse(result, () => "pending" as const);
  }).pipe(Atom.withLabel(`mobile-project-clones:${environmentId}`)),
);

export const environmentProjectCloneListAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProjectCloneSnapshot> => {
    const clones = get(environmentProjectClonesAtom(environmentId));
    return clones === "pending" ? EMPTY_CLONES : clones;
  }).pipe(Atom.withLabel(`mobile-project-clone-list:${environmentId}`)),
);

const projectCloneAtom = Atom.family((key: string) => {
  const ref = parseScopedProjectKey(key);
  return Atom.make((get): ProjectCloneState => {
    if (ref === null) return null;
    const clones = get(environmentProjectClonesAtom(ref.environmentId));
    if (clones === "pending") return "pending";
    return clones.find((clone) => clone.projectId === ref.projectId) ?? null;
  }).pipe(Atom.withLabel(`mobile-project-clone:${key}`));
});

export function useProjectClone(ref: ScopedProjectRef | null): ProjectCloneState {
  return useAtomValue(ref === null ? EMPTY_CLONE_ATOM : projectCloneAtom(scopedProjectKey(ref)));
}

/** Keeps an environment's clone stream warm while a destination screen is open so retry starts are visible. */
export function useMountEnvironmentProjectClones(environmentId: EnvironmentId | null): void {
  useAtomValue(
    environmentId === null ? EMPTY_CLONE_LIST_ATOM : environmentProjectCloneListAtom(environmentId),
  );
}

/** Start times of the clones the environment lists now, so a reused project's earlier attempt is not taken for a new one. */
export function listedCloneStarts(environmentId: EnvironmentId): ReadonlySet<string> {
  const result = appAtomRegistry.get(
    sourceControlEnvironment.projectClones({ environmentId, input: {} }),
  );
  return new Set(AsyncResult.getOrElse(result, () => []).map((clone) => clone.startedAt));
}

/** Resolves with the project's new clone once it settles, or null if removed after being seen or after five minutes. */
export function waitForHandoffClone(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  earlierStarts: ReadonlySet<string> = new Set(),
) {
  const atom = projectCloneAtom(scopedProjectKey({ environmentId, projectId }));
  const isNewClone = (state: ProjectCloneState): state is ProjectCloneSnapshot =>
    state !== null && state !== "pending" && !earlierStarts.has(state.startedAt);
  return new Promise<ProjectCloneSnapshot | null>((resolve) => {
    let unsubscribe: (() => void) | undefined;
    let settled = false;
    let seen = false;
    const finish = (value: ProjectCloneSnapshot | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 300_000);
    const check = (state: ProjectCloneState) => {
      if (settled) return;
      if (isNewClone(state)) {
        seen = true;
        if (state.phase !== "running") finish(state);
        return;
      }
      if (seen && state === null) finish(null);
    };
    unsubscribe = appAtomRegistry.subscribe(atom, check);
    if (settled) unsubscribe();
    else check(appAtomRegistry.get(atom));
  });
}
