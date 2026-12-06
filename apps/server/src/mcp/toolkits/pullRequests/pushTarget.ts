import type {
  OrchestrationProjectShell,
  OrchestrationV2ThreadShell,
  ProviderApprovalPushHooks,
  RuntimeMode,
  ThreadId,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type * as GitManager from "../../../git/GitManager.ts";
import { makeWorktreeOfBranch } from "../../../git/worktreeOfBranch.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import { PullRequestForgeError } from "./tools.ts";

const forgeFailure = (error: { readonly message: string }) =>
  new PullRequestForgeError({ detail: error.message, cause: error });

/**
 * A multi-repository project's folder is usually not a repository itself, so the PR opens from
 * the one repository the thread works in there.
 */
export const makePullRequestCwd = ({
  workspaceFolders,
  fileSystem,
  path,
}: {
  readonly workspaceFolders: WorkspaceFolders.WorkspaceFolders["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) =>
  Effect.fn("PullRequestsToolkit.pullRequestCwd")(function* (
    thread: Pick<OrchestrationV2ThreadShell, "projectId" | "worktreePath">,
    project: Pick<OrchestrationProjectShell, "workspaceRoot" | "repositoryIdentity">,
  ) {
    const own = thread.worktreePath ?? project.workspaceRoot;
    if (project.repositoryIdentity != null) return own;
    // A repository with no remote also has no identity; its PR must not go to a nested one.
    const ownIsRepository = yield* fileSystem
      .exists(path.join(own, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (ownIsRepository) return own;
    const { folders } = yield* workspaceFolders
      .forThread({ projectId: thread.projectId, worktreePath: thread.worktreePath })
      .pipe(Effect.mapError(forgeFailure));
    const repositories = folders.filter((folder) => folder.isGitRepository);
    if (repositories.length <= 1) return repositories[0]?.path ?? own;
    return yield* new PullRequestForgeError({
      detail: `This project's folder is not a repository and holds several (${repositories
        .map((folder) => folder.name)
        .join(", ")}), so pull_request_create cannot tell which one to open a PR from.`,
    });
  });

/** A push's hooks nobody approved yet, as `GitPushHooksUnapprovedError` carries them. */
export type UnapprovedPushHooks = Pick<
  GitManager.GitPushHooksUnapprovedError,
  "cwd" | "branch" | "files" | "commands" | "digest"
>;

/**
 * What one approval is given for, and so what a client that remembers approvals remembers it by:
 * the contents of the named files. The request's state carries these whole and its text the
 * start of each, so edited files read differently and are asked about again.
 */
export const pushHooksApprovalKey = (hooks: UnapprovedPushHooks) => [hooks.digest];

const normalizeHookPathForPrefix = (value: string) => {
  const forward = value.replaceAll("\\", "/");
  return /^[A-Za-z]:(?:\/|$)/.test(forward)
    ? `${forward[0]!.toLowerCase()}${forward.slice(1)}`
    : forward;
};

/** The branch and hooks one approval names, for a client that shows them as details. */
export const pushHooksNamed = (
  cwd: string,
  hooks: UnapprovedPushHooks,
): ProviderApprovalPushHooks => {
  // Prefer the worktree that will push (e.g. a sibling `head` worktree), falling back to the
  // thread's checkout for shared `.git/hooks` files. Normalize separators and Windows drive
  // letters so Git's forward-slash worktree paths match Node's backslash hook paths.
  const roots = [hooks.cwd, cwd]
    .filter((root): root is string => root !== undefined)
    .map((root) => normalizeHookPathForPrefix(root).replace(/\/+$/, ""))
    .filter((root) => root.length > 0);
  return {
    branch: hooks.branch,
    // Hooks kept in the checkout read as the person knows them, such as `.husky/pre-push`.
    files: hooks.files.map((file) => {
      const normalized = normalizeHookPathForPrefix(file);
      for (const root of roots) {
        if (normalized.startsWith(root) && normalized[root.length] === "/") {
          return file.slice(root.length + 1);
        }
      }
      return file;
    }),
    commands: hooks.commands,
  };
};

/** What the person approves: the push, the hooks named, and the start of the approval's key. */
export const pushHooksQuestion = (
  { branch, files, commands: configured }: ProviderApprovalPushHooks,
  hooks: UnapprovedPushHooks,
) => {
  const list = (one: string, many: string, items: ReadonlyArray<string>) =>
    items.length === 0
      ? []
      : items.length === 1
        ? [`${one} ${items[0]}`]
        : [`${many} ${items.slice(0, -1).join(", ")} and ${items.at(-1)}`];
  // A command is quoted whole on one line, so it cannot read as part of the question.
  const commands = configured.map(({ name, command }) => `${name} (${JSON.stringify(command)})`);
  const named = [
    ...list("hook file", "hook files", files),
    ...list("configured hook", "configured hooks", commands),
  ].join(" and its ");
  const key = pushHooksApprovalKey(hooks)
    .map((part) => part.slice(0, 8))
    .join(" ");
  return `Push ${branch} and run this repository's ${named} (contents ${key})?`;
};

/**
 * Whether a thread's pushes run the repository's hooks unasked: only where its own commands run
 * unasked, by the rule a worktree's commands follow. `pull_request_create` and a script's
 * approval both use it, so a script never skips a question the direct call would ask.
 */
export const pushHooksRunUnasked = (
  thread: Pick<OrchestrationV2ThreadShell, "linkOrigin" | "runtimeMode" | "interactionMode">,
  maxRuntimeMode: RuntimeMode | undefined,
) => TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode) === "permitted";

export interface PullRequestPushTargetShape {
  /**
   * Where `pull_request_create` pushes from for this thread, and what: the repository the thread
   * works in, or the worktree that has `head` checked out. `fullAccess` is whether the thread's own
   * commands run unasked, and so whether the repository's push hooks may too.
   */
  readonly resolve: (input: {
    readonly threadId: ThreadId;
    readonly head?: string | undefined;
  }) => Effect.Effect<
    { readonly cwd: string; readonly branch: string; readonly fullAccess: boolean },
    PullRequestForgeError
  >;
  /** `resolve`'s `fullAccess` alone; false for a thread that cannot be read. */
  readonly runsHooksUnasked: (threadId: ThreadId) => Effect.Effect<boolean>;
}

/**
 * Reads the stores, never `OrchestratorV2` or `GitManager`: provider drivers resolve push targets
 * before a call runs, and those services need the provider registry the drivers are built into.
 */
export class PullRequestPushTarget extends Context.Service<
  PullRequestPushTarget,
  PullRequestPushTargetShape
>()("onicode/mcp/toolkits/pullRequests/pushTarget/PullRequestPushTarget") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const gitCore = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = (yield* ServerSettings.ServerSettingsService).managedPolicy?.limits
    ?.maxRuntimeMode;
  const pullRequestCwd = makePullRequestCwd({ workspaceFolders, fileSystem, path });
  const worktreeOfBranch = makeWorktreeOfBranch({ gitCore, projects, fileSystem, path });

  return PullRequestPushTarget.of({
    resolve: Effect.fn("PullRequests.resolvePushTarget")(function* (input) {
      const thread = yield* projections
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(forgeFailure));
      if (thread === null || thread.deletedAt !== null) {
        return yield* new PullRequestForgeError({
          detail: `Thread ${input.threadId} was not found.`,
        });
      }
      const project = Option.getOrUndefined(
        yield* projects.getShell(thread.projectId).pipe(Effect.mapError(forgeFailure)),
      );
      if (project === undefined) {
        return yield* new PullRequestForgeError({
          detail: "This thread's project was not found.",
        });
      }
      const own = yield* pullRequestCwd(thread, project);
      const cwd =
        input.head === undefined
          ? own
          : yield* worktreeOfBranch(own, input.head, project.id).pipe(
              Effect.mapError(forgeFailure),
            );
      const branch =
        input.head ??
        (yield* gitCore.statusDetails(cwd).pipe(Effect.mapError(forgeFailure))).branch ??
        "HEAD";
      return { cwd, branch, fullAccess: pushHooksRunUnasked(thread, maxRuntimeMode) };
    }),
    runsHooksUnasked: Effect.fn("PullRequests.pushHooksRunUnasked")(function* (threadId) {
      const thread = yield* projections
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      return (
        thread !== null && thread.deletedAt === null && pushHooksRunUnasked(thread, maxRuntimeMode)
      );
    }),
  });
});

export const layer = Layer.effect(PullRequestPushTarget, make);
