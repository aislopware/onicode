import { EnvironmentId, ProjectId, type ProjectCloneSnapshot } from "@onicode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { clones } = vi.hoisted(() => ({
  clones: { backing: null as Atom.Writable<AsyncResult.AsyncResult<unknown, unknown>> | null },
}));

vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return { serverEnvironment: { configValueAtom: () => Atom.make({}) } };
});
vi.mock("./sourceControl", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const backing = Atom.make<AsyncResult.AsyncResult<unknown, unknown>>(AsyncResult.success([]));
  const stream = Atom.make((get) => get(backing));
  clones.backing = backing;
  return { sourceControlEnvironment: { projectClones: () => stream } };
});

import { appAtomRegistry } from "./atom-registry";
import { listedCloneStarts, waitForHandoffClone } from "./projectClones";

const environmentId = EnvironmentId.make("target");
const projectId = ProjectId.make("project-reused");
const snapshot = (
  phase: ProjectCloneSnapshot["phase"],
  startedAt: string,
): ProjectCloneSnapshot => ({
  projectId,
  remoteUrl: "https://github.com/acme/repo.git",
  destinationPath: "/work/repo",
  repository: null,
  phase,
  stage: "connecting",
  percent: null,
  detail: null,
  error: phase === "failed" ? "Authentication failed" : null,
  startedAt,
  endedAt: null,
  sequence: 0,
});

it("waits for the new clone on live stream updates when the reused project still lists its failed attempt", async () => {
  const backing = clones.backing!;
  const setClones = (list: ReadonlyArray<ProjectCloneSnapshot>) =>
    appAtomRegistry.set(backing, AsyncResult.success(list, { waiting: true }));
  setClones([snapshot("failed", "2026-12-09T10:00:00.000Z")]);
  const earlierStarts = listedCloneStarts(environmentId);

  const waited = waitForHandoffClone(environmentId, projectId, earlierStarts);
  // Stale refresh still carrying the failed attempt or an unrelated empty snapshot must not resolve early.
  setClones([snapshot("failed", "2026-12-09T10:00:00.000Z")]);
  setClones([]);
  setClones([snapshot("running", "2026-12-09T10:05:00.000Z")]);
  setClones([snapshot("done", "2026-12-09T10:05:00.000Z")]);

  await expect(waited).resolves.toMatchObject({ phase: "done" });
});

it("resolves null when a seen running clone is removed before finishing", async () => {
  const backing = clones.backing!;
  const setClones = (list: ReadonlyArray<ProjectCloneSnapshot>) =>
    appAtomRegistry.set(backing, AsyncResult.success(list, { waiting: true }));
  setClones([]);

  const waited = waitForHandoffClone(environmentId, projectId, new Set());
  setClones([snapshot("running", "2026-12-09T10:10:00.000Z")]);
  setClones([]);

  await expect(waited).resolves.toBeNull();
});
