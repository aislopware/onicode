import { GitCommandError, type ProjectId, type ProjectTrackedFolder } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { canonicalize, contains } from "../workspace/workspaceLease.ts";

function describeBusyCheckout(titles: ReadonlyArray<string>): string {
  const quoted = titles.map((title) => `'${title}'`);
  const names =
    quoted.length <= 2
      ? quoted.join(" and ")
      : `${quoted.slice(0, 2).join(", ")} and ${quoted.length - 2} more`;
  return `${names} ${quoted.length === 1 ? "is" : "are"} still working in this checkout. Wait for ${quoted.length === 1 ? "it" : "them"} to finish, or use a worktree for a separate branch.`;
}

/** Switching a shared checkout's ref moves every thread working in it, mid-turn included. */
export class SharedCheckoutGuard extends Context.Service<
  SharedCheckoutGuard,
  {
    /** Fails while a thread with a run in progress works in the checkout at `root`. */
    readonly assertIdle: (input: {
      readonly operation: string;
      readonly cwd: string;
      readonly root: string;
    }) => Effect.Effect<void, GitCommandError>;
    /**
     * The titles of the threads with a run in progress in the checkout at `root`; fails only
     * when that cannot be checked.
     */
    readonly busyThreads: (input: {
      readonly operation: string;
      readonly cwd: string;
      readonly root: string;
    }) => Effect.Effect<ReadonlyArray<string>, GitCommandError>;
  }
>()("onicode/git/sharedCheckoutGuard") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const taskFolderStore = yield* TaskFolderStore.TaskFolderStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const repositoryRoot = (cwd: string) =>
    registry
      .detect({ cwd })
      .pipe(
        Effect.flatMap((handle) =>
          handle?.kind === "git"
            ? canonicalize(fileSystem, path, handle.repository.rootPath)
            : Effect.succeed(null),
        ),
      );

  const busyThreads: SharedCheckoutGuard["Service"]["busyThreads"] = Effect.fn(
    "SharedCheckoutGuard.busyThreads",
  )(function* ({ operation, cwd, root }) {
    const unverified = (cause: unknown) =>
      new GitCommandError({
        operation,
        command: "git checkout",
        cwd,
        detail: "Could not check whether a thread is working in this checkout.",
        cause,
      });
    const threads = yield* projections.listThreadsWithActiveRun().pipe(Effect.mapError(unverified));
    if (threads.length === 0) return [];
    const localProjectIds = [
      ...new Set(
        threads.flatMap((thread) => (thread.worktreePath === null ? [thread.projectId] : [])),
      ),
    ];
    const projectsById = new Map<
      ProjectId,
      {
        readonly workspaceRoot: string;
        readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
      }
    >(
      localProjectIds.length === 0
        ? []
        : (yield* projects
            .list({ projectIds: localProjectIds, includeDeleted: true })
            .pipe(Effect.mapError(unverified))).map((project) => [
            project.projectId,
            {
              workspaceRoot: project.workspaceRoot,
              trackedFolders: project.trackedFolders ?? [],
            },
          ]),
    );
    const checkout = yield* canonicalize(fileSystem, path, root);
    // A thread in a task folder records its project folder, which sits beside or above each checkout.
    const checkoutTaskFolder = yield* taskFolderStore
      .findContaining(checkout)
      .pipe(Effect.orElseSucceed(() => null));
    const taskProjectPath =
      checkoutTaskFolder === null
        ? null
        : yield* canonicalize(fileSystem, path, path.resolve(checkoutTaskFolder.projectPath));
    const isCheckoutOrNestedInCheckout = (
      folder: string,
      treatUnresolvedRepositoryAsMatch: boolean,
    ) => {
      if (!contains(path, checkout, folder)) return Effect.succeed(false);
      if (path.relative(checkout, folder) === "") return Effect.succeed(true);
      // An unreadable repository counts as this one: the switch must not pass on a guess.
      return repositoryRoot(folder).pipe(
        Effect.map(
          (folderRoot) =>
            (folderRoot === null && treatUnresolvedRepositoryAsMatch) ||
            (folderRoot !== null && path.relative(folderRoot, checkout) === ""),
        ),
        Effect.orElseSucceed(() => true),
      );
    };
    const busy = yield* Effect.filter(
      threads,
      (thread) =>
        Effect.gen(function* () {
          if (thread.worktreePath !== null) {
            const folder = yield* canonicalize(fileSystem, path, path.resolve(thread.worktreePath));
            if (taskProjectPath !== null && path.relative(folder, taskProjectPath) === "") {
              return true;
            }
            // A worktree inside the checkout shares it unless it is its own repository/worktree.
            if (yield* isCheckoutOrNestedInCheckout(folder, true)) return true;
            // A task folder reaches the checkouts inside it.
            return (
              contains(path, folder, checkout) &&
              (yield* repositoryRoot(folder).pipe(
                Effect.map((folderRoot) => folderRoot === null),
                Effect.orElseSucceed(() => true),
              ))
            );
          }
          const project = projectsById.get(thread.projectId);
          if (project === undefined) return false;
          const rootFolder = yield* canonicalize(
            fileSystem,
            path,
            path.resolve(project.workspaceRoot),
          );
          // A project in a subdirectory shares the checkout, unless it is a repository of its own.
          if (yield* isCheckoutOrNestedInCheckout(rootFolder, true)) return true;
          // Explicit tracked folders share the checkout when they point at it or inside it.
          for (const tracked of project.trackedFolders) {
            const trackedFolder = yield* canonicalize(fileSystem, path, path.resolve(tracked.path));
            if (yield* isCheckoutOrNestedInCheckout(trackedFolder, false)) return true;
          }
          // A folder of repositories reaches child checkouts inside it unless onicode.json ignores them.
          if (
            contains(path, rootFolder, checkout) &&
            (yield* repositoryRoot(rootFolder).pipe(
              Effect.map((folderRoot) => folderRoot === null),
              Effect.orElseSucceed(() => true),
            ))
          ) {
            const discovered = yield* WorkspaceFolders.discoverFolders(project.workspaceRoot).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
            if (discovered === null) return true;
            for (const folder of discovered) {
              const discoveredFolder = yield* canonicalize(
                fileSystem,
                path,
                path.resolve(folder.path),
              );
              if (path.relative(checkout, discoveredFolder) === "") return true;
            }
          }
          return false;
        }),
      { concurrency: "unbounded" },
    );
    return busy.map((thread) => thread.title);
  });

  const assertIdle: SharedCheckoutGuard["Service"]["assertIdle"] = Effect.fn(
    "SharedCheckoutGuard.assertIdle",
  )(function* (input) {
    const busy = yield* busyThreads(input);
    if (busy.length === 0) return;
    return yield* new GitCommandError({
      operation: input.operation,
      command: "git checkout",
      cwd: input.cwd,
      detail: describeBusyCheckout(busy),
    });
  });

  return SharedCheckoutGuard.of({ assertIdle, busyThreads });
});

export const layer = Layer.effect(SharedCheckoutGuard, make);

export const layerAllowAll: Layer.Layer<SharedCheckoutGuard> = Layer.succeed(
  SharedCheckoutGuard,
  SharedCheckoutGuard.of({
    assertIdle: Effect.fn("SharedCheckoutGuard.assertIdle")(() => Effect.void),
    busyThreads: Effect.fn("SharedCheckoutGuard.busyThreads")(() => Effect.succeed([])),
  }),
);
