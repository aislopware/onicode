import { EnvironmentId, type ProjectReadFileResult } from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const testState = await vi.hoisted(async () => {
  const { AsyncResult, Atom, AtomRegistry } = await import("effect/reactivity");
  return {
    registry: AtomRegistry.make(),
    projectFile: Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult | null>>(
      AsyncResult.initial(),
    ),
  };
});
vi.mock("~/rpc/atomRegistry", () => ({ appAtomRegistry: testState.registry }));
vi.mock("~/components/files/projectFilesQueryState", () => ({
  getProjectFileQueryAtom: () => testState.projectFile,
  resolveProjectFileQueryData: (
    _environmentId: unknown,
    _workspaceRoot: unknown,
    _relativePath: unknown,
    data: ProjectReadFileResult | null,
  ) => data,
}));

import { peekOniProjectFile, readOniProjectFile } from "./oniProjectFileDefaults";

const environmentId = EnvironmentId.make("environment-project-file");
const worktreeFile: ProjectReadFileResult = {
  relativePath: "onicode.json",
  contents: JSON.stringify({ defaultThreadEnvMode: "worktree" }),
  byteLength: 34,
  truncated: false,
};

it("peeks a loaded onicode.json as current only while it is fresh and not refetching", () => {
  expect(peekOniProjectFile(environmentId, "/repo")).toBeUndefined();

  testState.registry.set(testState.projectFile, AsyncResult.success(worktreeFile));
  expect(peekOniProjectFile(environmentId, "/repo")).toEqual({
    projectFile: { defaultThreadEnvMode: "worktree" },
    current: true,
  });

  // An edit to the file refetches it; the old copy is only a guess until the read lands.
  testState.registry.set(
    testState.projectFile,
    AsyncResult.success(worktreeFile, { waiting: true }),
  );
  expect(peekOniProjectFile(environmentId, "/repo")).toEqual({
    projectFile: { defaultThreadEnvMode: "worktree" },
    current: false,
  });

  // A copy past the query's stale time may predate an edit made outside the app.
  testState.registry.set(
    testState.projectFile,
    AsyncResult.success(worktreeFile, { timestamp: 0 }),
  );
  expect(peekOniProjectFile(environmentId, "/repo")?.current).toBe(false);
});

describe("readOniProjectFile", () => {
  it.each([
    [
      "takes a refresh that finds no file",
      AsyncResult.success({ ...worktreeFile, contents: "", exists: false }),
      null,
    ],
    [
      "keeps the last file when a refresh fails",
      AsyncResult.failure<ProjectReadFileResult | null, never>(Cause.die("read failed"), {
        previousSuccess: Option.some(AsyncResult.success(worktreeFile)),
      }),
      { defaultThreadEnvMode: "worktree" },
    ],
  ])("%s", async (_, settled, expected) => {
    testState.registry.set(
      testState.projectFile,
      AsyncResult.waiting(AsyncResult.success(worktreeFile)),
    );
    const read = readOniProjectFile(environmentId, "/repo");
    testState.registry.set(testState.projectFile, settled);
    await expect(read).resolves.toEqual(expected);
  });

  it("keeps the last file when a refresh never answers", async () => {
    vi.useFakeTimers();
    try {
      testState.registry.set(
        testState.projectFile,
        AsyncResult.waiting(AsyncResult.success(worktreeFile)),
      );
      const read = readOniProjectFile(environmentId, "/repo");
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(read).resolves.toEqual({ defaultThreadEnvMode: "worktree" });
    } finally {
      vi.useRealTimers();
    }
  });
});
