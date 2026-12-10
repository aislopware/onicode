import { EnvironmentId, ProjectId, type ProjectCloneSnapshot } from "@onicode/contracts";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { addProjectToMachine, withDecodedBom } from "./addProjectToMachine";

const { clonesAtom, startReply, startHandled, readResults, writeCalls } = vi.hoisted(() => ({
  clonesAtom: { current: null as Atom.Writable<ReadonlyArray<ProjectCloneSnapshot>> | null },
  startReply: { projectId: "" },
  startHandled: { resolve: () => {} },
  readResults: new Map<string, { contents: string; byteLength: number; truncated: boolean }>(),
  writeCalls: [] as Array<{ cwd: string; relativePath: string; contents: string }>,
}));

vi.mock("@onicode/client-runtime/state/runtime", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    executeAtomQuery: vi.fn(async (_registry, query: { input?: { relativePath?: string } }) => {
      const path = query?.input?.relativePath ?? "";
      const hit = readResults.get(path);
      return hit
        ? AsyncResult.success(hit)
        : AsyncResult.fail(new Error(`Missing fixture for ${path}`));
    }),
    squashAtomCommandFailure: vi.fn((result: { cause?: unknown }) => result?.cause),
    runAtomCommand: vi.fn(
      async (
        _registry,
        command: { _kind?: string },
        args: { input?: { cwd?: string; relativePath?: string; contents?: string } },
      ) => {
        if (command?._kind === "writeFile") {
          writeCalls.push({
            cwd: args.input?.cwd ?? "",
            relativePath: args.input?.relativePath ?? "",
            contents: args.input?.contents ?? "",
          });
          return AsyncResult.success(undefined);
        }
        return AsyncResult.success({ projectId: startReply.projectId, cwd: "/work/repo" });
      },
    ),
  };
});
vi.mock("../state/projectClones", async () => {
  const { Atom } = await import("effect/reactivity");
  clonesAtom.current = Atom.make<ReadonlyArray<ProjectCloneSnapshot>>([]);
  return { environmentProjectClonesAtom: () => clonesAtom.current };
});
vi.mock("../state/sourceControl", () => ({
  sourceControlEnvironment: { startProjectClone: { _kind: "startProjectClone" } },
}));
vi.mock("../state/projects", () => ({
  projectEnvironment: {
    readFile: (args: unknown) => args,
    writeFile: { _kind: "writeFile" },
  },
}));
vi.mock("../state/entities", () => ({
  readProject: vi.fn(() => undefined),
}));
vi.mock("../components/sourceControlAppAccessToast", () => ({
  suggestAppAccessForRemote: vi.fn(() => startHandled.resolve()),
}));

describe("withDecodedBom", () => {
  it.each([
    ["restores a BOM the read decoded away", "FOO=bar\n", 11, "\uFEFFFOO=bar\n"],
    ["leaves text without a BOM alone", "FOO=bar\n", 8, "FOO=bar\n"],
    ["counts multi-byte characters as bytes", "KEY=é€\n", 10, "KEY=é€\n"],
  ])("%s", (_name, contents, byteLength, expected) => {
    expect(withDecodedBom({ contents, byteLength })).toBe(expected);
  });
});

describe("addProjectToMachine", () => {
  it("waits for the new clone when the start reply beats the list for a reused project", async () => {
    const reusedId = ProjectId.make("project-reused");
    startReply.projectId = reusedId;
    const snapshot = (
      phase: ProjectCloneSnapshot["phase"],
      startedAt: string,
      sequence: number,
    ): ProjectCloneSnapshot => ({
      projectId: reusedId,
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
      sequence,
    });
    const atom = clonesAtom.current!;
    appAtomRegistry.set(atom, [snapshot("failed", "2026-12-09T10:00:00.000Z", 7)]);
    const handled = new Promise<void>((resolve) => {
      startHandled.resolve = resolve;
    });

    const added = addProjectToMachine(
      {
        source: { environmentId: EnvironmentId.make("source"), cwd: "/src/repo" },
        subdirectory: "",
        target: { environmentId: EnvironmentId.make("target"), label: "Target" },
        projectId: ProjectId.make("project-requested"),
        title: "repo",
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        files: [],
      },
      { waitUntilReady: true },
    );
    await handled;
    appAtomRegistry.set(atom, [snapshot("running", "2026-12-09T10:05:00.000Z", 8)]);
    appAtomRegistry.set(atom, [snapshot("done", "2026-12-09T10:05:00.000Z", 9)]);

    await expect(added).resolves.toBe(reusedId);
  });

  it("writes copied files against the settled subdirectory workspaceRoot when a nested clone moves there", async () => {
    writeCalls.length = 0;
    readResults.clear();
    readResults.set(".env", { contents: "KEY=1\n", byteLength: 6, truncated: false });
    const nestedId = ProjectId.make("project-nested");
    startReply.projectId = nestedId;
    const atom = clonesAtom.current!;
    appAtomRegistry.set(atom, []);
    const handled = new Promise<void>((resolve) => {
      startHandled.resolve = resolve;
    });

    const added = addProjectToMachine(
      {
        source: { environmentId: EnvironmentId.make("source"), cwd: "/src/repo/apps/web" },
        subdirectory: "apps/web",
        target: { environmentId: EnvironmentId.make("target"), label: "Target" },
        projectId: nestedId,
        title: "web",
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        files: [".env"],
      },
      { waitUntilReady: true },
    );
    await handled;
    appAtomRegistry.set(atom, [
      {
        projectId: nestedId,
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        workspaceRoot: "/work/repo/apps/web",
        repository: null,
        phase: "done",
        stage: "connecting",
        percent: 100,
        detail: null,
        error: null,
        startedAt: "2026-12-10T10:00:00.000Z",
        endedAt: "2026-12-10T10:00:05.000Z",
        sequence: 1,
      },
    ]);

    await expect(added).resolves.toBe(nestedId);
    expect(writeCalls).toEqual([
      { cwd: "/work/repo/apps/web", relativePath: ".env", contents: "KEY=1\n" },
    ]);
  });

  it("falls back to root cwd with subdirectory prefix when a nested clone stays at the checkout root", async () => {
    writeCalls.length = 0;
    readResults.clear();
    readResults.set(".env", { contents: "KEY=2\n", byteLength: 6, truncated: false });
    const fallbackId = ProjectId.make("project-nested-fallback");
    startReply.projectId = fallbackId;
    const atom = clonesAtom.current!;
    appAtomRegistry.set(atom, []);
    const handled = new Promise<void>((resolve) => {
      startHandled.resolve = resolve;
    });

    const added = addProjectToMachine(
      {
        source: { environmentId: EnvironmentId.make("source"), cwd: "/src/repo/apps/web" },
        subdirectory: "apps/web",
        target: { environmentId: EnvironmentId.make("target"), label: "Target" },
        projectId: fallbackId,
        title: "web",
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        files: [".env"],
      },
      { waitUntilReady: true },
    );
    await handled;
    appAtomRegistry.set(atom, [
      {
        projectId: fallbackId,
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        workspaceRoot: "/work/repo",
        repository: null,
        phase: "done",
        stage: "connecting",
        percent: 100,
        detail: null,
        error: null,
        startedAt: "2026-12-10T10:01:00.000Z",
        endedAt: "2026-12-10T10:01:05.000Z",
        sequence: 2,
      },
    ]);

    await expect(added).resolves.toBe(fallbackId);
    expect(writeCalls).toEqual([
      { cwd: "/work/repo", relativePath: "apps/web/.env", contents: "KEY=2\n" },
    ]);
  });
});
