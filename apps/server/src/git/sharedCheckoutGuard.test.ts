import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as SharedCheckoutGuard from "./sharedCheckoutGuard.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");
const nestedProjectId = ProjectId.make("project-nested");
const childRepositoryProjectId = ProjectId.make("project-child-repository");
const trackedProjectId = ProjectId.make("project-tracked");
const trackedNestedProjectId = ProjectId.make("project-tracked-nested");
const missingTrackedProjectId = ProjectId.make("project-tracked-missing");

type ProjectFixture =
  | string
  | {
      readonly workspaceRoot: string;
      readonly trackedFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
    };

const posixProjects: Readonly<Record<string, ProjectFixture>> = {
  [projectId]: "/repo",
  [nestedProjectId]: "/repo/packages/app",
  [childRepositoryProjectId]: "/repo/child",
  [trackedProjectId]: {
    workspaceRoot: "/workspace",
    trackedFolders: [{ path: "/repo", name: "repo" }],
  },
  [trackedNestedProjectId]: {
    workspaceRoot: "/workspace-nested",
    trackedFolders: [{ path: "/repo/packages/lib", name: "lib" }],
  },
  [missingTrackedProjectId]: {
    workspaceRoot: "/workspace-missing",
    trackedFolders: [{ path: "/repo/missing", name: "missing" }],
  },
  [otherProjectId]: "/other",
};

const thread = (
  title: string,
  overrides: { readonly projectId?: ProjectId; readonly worktreePath?: string } = {},
) => ({
  id: ThreadId.make(title),
  title,
  projectId: overrides.projectId ?? projectId,
  worktreePath: overrides.worktreePath ?? null,
});

const guardLayer = (input: {
  readonly threads: ReadonlyArray<ReturnType<typeof thread>>;
  readonly projects?: Readonly<Record<string, ProjectFixture>>;
  /** The repository each folder belongs to; "fail" when Git cannot read it. */
  readonly repositoryRoots?: Readonly<Record<string, string | null | "fail">>;
  readonly taskFolders?: Readonly<Record<string, { readonly projectPath: string } | null>>;
  readonly failThreadLookup?: boolean;
  readonly platform?: Layer.Layer<FileSystem.FileSystem | Path.Path>;
}) => {
  const sqlite = Layer.fresh(SqlitePersistence.layerMemory);
  return SharedCheckoutGuard.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
            ProjectionStore.ProjectionStoreV2.of({
              ...store,
              listThreadsWithActiveRun: () =>
                input.failThreadLookup
                  ? Effect.fail("thread lookup failed" as never)
                  : Effect.succeed(input.threads),
            }),
          ),
        ).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(sqlite),
          Layer.provide(NodeCrypto.layer),
        ),
        Layer.effect(
          ProjectStore.ProjectStoreV2,
          Effect.map(ProjectStore.ProjectStoreV2, (store) =>
            ProjectStore.ProjectStoreV2.of({
              ...store,
              list: (options) =>
                Effect.succeed(
                  Object.entries(input.projects ?? posixProjects)
                    .filter(([id]) => options?.projectIds?.includes(ProjectId.make(id)) ?? true)
                    .map(([id, project]) =>
                      typeof project === "string"
                        ? { projectId: id, workspaceRoot: project, trackedFolders: [] }
                        : {
                            projectId: id,
                            workspaceRoot: project.workspaceRoot,
                            trackedFolders: project.trackedFolders ?? [],
                          },
                    ) as never,
                ),
            }),
          ),
        ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(sqlite)),
        Layer.effect(
          VcsDriverRegistry.VcsDriverRegistry,
          Effect.map(VcsDriverRegistry.VcsDriverRegistry, (registry) =>
            VcsDriverRegistry.VcsDriverRegistry.of({
              ...registry,
              detect: ({ cwd }) => {
                const rootPath = input.repositoryRoots?.[cwd];
                if (rootPath === undefined) {
                  return Effect.die(`unexpected repository lookup: ${cwd}`);
                }
                if (rootPath === "fail") return Effect.fail("unreadable repository" as never);
                return Effect.succeed(
                  rootPath === null
                    ? null
                    : ({
                        kind: "git",
                        repository: { rootPath },
                      } as VcsDriverRegistry.VcsDriverHandle),
                );
              },
            }),
          ),
        ).pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provide(VcsProcess.layer),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        Layer.effect(
          TaskFolderStore.TaskFolderStore,
          Effect.map(TaskFolderStore.TaskFolderStore, (store) =>
            TaskFolderStore.TaskFolderStore.of({
              ...store,
              findContaining: (target) => {
                const folder = input.taskFolders?.[target] ?? null;
                return Effect.succeed(
                  folder === null
                    ? null
                    : ({ root: target, projectPath: folder.projectPath } as never),
                );
              },
            }),
          ),
        ).pipe(Layer.provide(TaskFolderStore.layer), Layer.provide(sqlite)),
      ),
    ),
    Layer.provide(
      input.platform ??
        Layer.merge(
          Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
          ),
          NodePath.layerPosix,
        ),
    ),
  );
};

const assertIdle = (root: string, cwd = root) =>
  Effect.gen(function* () {
    const guard = yield* SharedCheckoutGuard.SharedCheckoutGuard;
    return yield* guard.assertIdle({ operation: "test", cwd, root });
  });

const busyDetail = (titles: ReadonlyArray<string>) =>
  `${titles.map((title) => `'${title}'`).join(" and ")} ${titles.length === 1 ? "is" : "are"} still working in this checkout.`;

describe("SharedCheckoutGuard.assertIdle", () => {
  it.effect.each([
    {
      name: "a subdirectory project, not a nested repository or another project",
      root: "/repo",
      threads: [
        thread("local running"),
        thread("nested running", { projectId: nestedProjectId }),
        thread("child repository running", { projectId: childRepositoryProjectId }),
        thread("other running", { projectId: otherProjectId }),
      ],
      repositoryRoots: { "/repo/packages/app": "/repo", "/repo/child": "/repo/child" },
      busy: ["local running", "nested running"],
    },
    {
      name: "threads sharing a worktree",
      root: "/worktrees/a",
      threads: [
        thread("same worktree", { worktreePath: "/worktrees/a" }),
        thread("other worktree", { worktreePath: "/worktrees/b" }),
        thread("local running"),
      ],
      busy: ["same worktree"],
    },
    {
      name: "a worktree placed inside the checkout",
      root: "/repo",
      threads: [thread("inner worktree", { worktreePath: "/repo/.worktrees/x" })],
      repositoryRoots: { "/repo/.worktrees/x": "/repo/.worktrees/x" },
      busy: [],
    },
    {
      name: "a task folder holding the checkout",
      root: "/tasks/fix/app",
      threads: [
        thread("task running", { worktreePath: "/tasks/fix" }),
        thread("outer repository running"),
      ],
      projects: { [projectId]: "/tasks" },
      repositoryRoots: { "/tasks/fix": null, "/tasks": "/tasks" },
      busy: ["task running"],
    },
    {
      name: "a sibling or nested checkout in a multi-repository worktree thread's task folder",
      root: "/tasks/a/other-repo",
      threads: [
        thread("multi-repo worktree running", { worktreePath: "/tasks/a/shop" }),
        thread("other worktree running", { worktreePath: "/tasks/b/shop" }),
      ],
      taskFolders: { "/tasks/a/other-repo": { projectPath: "/tasks/a/shop" } },
      busy: ["multi-repo worktree running"],
    },
    {
      name: "a nested project whose repository cannot be read",
      root: "/repo",
      threads: [thread("nested running", { projectId: nestedProjectId })],
      repositoryRoots: { "/repo/packages/app": "fail" },
      busy: ["nested running"],
    },
    {
      name: "Git's spelling of a Windows root against a saved backslash path",
      root: "C:/repo",
      threads: [
        thread("nested running", { projectId: nestedProjectId }),
        thread("other running", { projectId: otherProjectId }),
      ],
      projects: { [nestedProjectId]: "c:\\repo\\packages\\app", [otherProjectId]: "C:\\other" },
      repositoryRoots: { "c:\\repo\\packages\\app": "C:/repo" },
      platform: Layer.merge(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
        ),
        NodePath.layerWin32,
      ),
      busy: ["nested running"],
    },
    {
      name: "tracked folders referencing the checkout or a nested folder, not missing or worktree threads",
      root: "/repo",
      threads: [
        thread("tracked running", { projectId: trackedProjectId }),
        thread("tracked nested running", { projectId: trackedNestedProjectId }),
        thread("tracked worktree running", {
          projectId: trackedProjectId,
          worktreePath: "/worktrees/a",
        }),
        thread("tracked missing running", { projectId: missingTrackedProjectId }),
      ],
      repositoryRoots: {
        "/repo/packages/lib": "/repo",
        "/repo/missing": null,
      },
      busy: ["tracked running", "tracked nested running"],
    },
    {
      name: "Windows nested tracked folders without false prefix matches",
      root: "C:/repo",
      threads: [
        thread("win tracked running", { projectId: trackedProjectId }),
        thread("win nested running", { projectId: trackedNestedProjectId }),
        thread("win prefix other running", { projectId: otherProjectId }),
      ],
      projects: {
        [trackedProjectId]: {
          workspaceRoot: "C:\\workspace",
          trackedFolders: [{ path: "C:\\repo", name: "repo" }],
        },
        [trackedNestedProjectId]: {
          workspaceRoot: "C:\\workspace-nested",
          trackedFolders: [{ path: "C:\\repo\\packages\\lib", name: "lib" }],
        },
        [otherProjectId]: {
          workspaceRoot: "C:\\workspace-other",
          trackedFolders: [{ path: "C:\\repo-other", name: "repo-other" }],
        },
      },
      repositoryRoots: { "C:\\repo\\packages\\lib": "C:/repo" },
      platform: Layer.merge(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
        ),
        NodePath.layerWin32,
      ),
      busy: ["win tracked running", "win nested running"],
    },
    {
      name: "no thread working",
      root: "/repo",
      threads: [],
      busy: [],
    },
  ])("busy threads with $name", ({ root, busy, ...input }) =>
    Effect.gen(function* () {
      const result = yield* assertIdle(root, `${root}/src`).pipe(
        Effect.flip,
        Effect.option,
        Effect.provide(guardLayer(input)),
      );
      if (busy.length === 0) {
        expect(result._tag).toBe("None");
        return;
      }
      const detail = result._tag === "Some" ? result.value.detail : "";
      expect(detail.slice(0, busyDetail(busy).length)).toBe(busyDetail(busy));
    }),
  );

  it.effect("refuses a switch when the running threads cannot be read", () =>
    Effect.gen(function* () {
      const error = yield* assertIdle("/repo").pipe(
        Effect.flip,
        Effect.provide(guardLayer({ threads: [], failThreadLookup: true })),
      );
      expect(error.detail).toBe("Could not check whether a thread is working in this checkout.");
    }),
  );

  it.effect("refuses a switch while a thread works in the checkout through a symlink", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "onicode-guard-" });
      const real = path.join(tmp, "real");
      yield* fileSystem.makeDirectory(real);
      yield* fileSystem.symlink(real, path.join(tmp, "alias"));
      // Git reports the resolved path; the project keeps the one the user picked.
      const root = yield* fileSystem.realPath(real);
      const error = yield* assertIdle(root).pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            threads: [thread("local running")],
            projects: { [projectId]: path.join(tmp, "alias") },
            platform: NodeServices.layer,
          }),
        ),
      );
      expect(error.detail).toMatch(/^'local running' is still working/);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a switch in a freshly discovered child repo and allows an ignored one", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "onicode-shared-guard-test-",
      });
      const workspace = path.join(tempRoot, "workspace");
      const otherWorkspace = path.join(tempRoot, "other-workspace");
      const newRepo = path.join(workspace, "new-repo");
      const newRepoSrc = path.join(newRepo, "src");
      const ignoredRepo = path.join(workspace, "ignored-repo");
      for (const dir of [
        otherWorkspace,
        newRepoSrc,
        path.join(newRepo, ".git"),
        path.join(ignoredRepo, ".git"),
      ]) {
        yield* fileSystem.makeDirectory(dir, { recursive: true });
      }
      yield* fileSystem.writeFileString(
        path.join(workspace, "onicode.json"),
        JSON.stringify({ ignoreRepositories: ["ignored-repo"] }),
      );

      const realWorkspace = yield* fileSystem.realPath(workspace);
      const realNewRepo = yield* fileSystem.realPath(newRepo);
      const realIgnoredRepo = yield* fileSystem.realPath(ignoredRepo);
      const layer = guardLayer({
        projects: {
          [trackedProjectId]: { workspaceRoot: workspace, trackedFolders: [] },
          [otherProjectId]: { workspaceRoot: otherWorkspace, trackedFolders: [] },
        },
        repositoryRoots: {
          [realWorkspace]: null,
        },
        threads: [
          thread("workspace local running", { projectId: trackedProjectId }),
          thread("sibling local running", { projectId: otherProjectId }),
        ],
        platform: NodeServices.layer,
      });

      const error = yield* assertIdle(realNewRepo, newRepoSrc).pipe(
        Effect.flip,
        Effect.provide(layer),
      );
      expect(error.detail).toMatch(/^'workspace local running' is still working/);

      yield* assertIdle(realIgnoredRepo).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
