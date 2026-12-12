import type { ProjectId } from "@onicode/contracts";
import { GitManagerError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import type * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const parsePorcelainWorktreeForRef = (stdout: string, refName: string): string => {
  for (const stanza of stdout.split(/\r?\n\r?\n/)) {
    let worktree = "";
    let branchRef = "";
    for (const line of stanza.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) worktree = line.slice("worktree ".length);
      else if (line.startsWith("branch ")) branchRef = line.slice("branch ".length);
    }
    if (branchRef === refName && worktree !== "") return worktree;
  }
  return "";
};

/**
 * The worktree where `branch` is checked out, so a push runs from the checkout that holds it.
 * Built from the services it reads, not from `GitManager`: provider drivers resolve push targets
 * too, and `GitManager`'s layer needs the provider registry they are built into.
 */
export const makeWorktreeOfBranch = ({
  gitCore,
  projects,
  fileSystem,
  path,
}: {
  readonly gitCore: GitVcsDriver.GitVcsDriver["Service"];
  readonly projects: ProjectStore.ProjectStoreV2["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) =>
  Effect.fn("GitManager.worktreeOfBranch")(function* (
    cwd: string,
    branch: string,
    projectId: ProjectId,
  ) {
    const fail = (detail: string) =>
      new GitManagerError({ operation: "createPullRequest", cwd, detail });
    const refName = `refs/heads/${branch}`;
    const commonDir = Effect.fn("GitManager.worktreeOfBranch.commonDir")(function* (
      checkout: string,
    ) {
      const result = yield* gitCore
        .execute({
          operation: "GitManager.worktreeOfBranch.commonDir",
          cwd: checkout,
          args: ["rev-parse", "--git-common-dir"],
          // Keep stderr in English so `not_a_repository` classification works on non-English hosts.
          env: { LC_ALL: "C", LANGUAGE: "C" },
        })
        .pipe(
          Effect.map((output) => ({ _tag: "ok" as const, output })),
          Effect.catch((error) =>
            Effect.succeed(
              error.reason === "not_a_repository"
                ? { _tag: "not-a-repo" as const }
                : { _tag: "error" as const },
            ),
          ),
        );
      if (result._tag !== "ok") return result;
      // Without --path-format, which Git before 2.31 lacks: absolute, or from the physical
      // `checkout`, so a symlinked subdirectory resolves `..` the way Git did.
      return yield* fileSystem.realPath(checkout).pipe(
        Effect.flatMap((physicalCheckout) =>
          fileSystem.realPath(
            path.resolve(physicalCheckout, result.output.stdout.replace(/\r?\n$/, "")),
          ),
        ),
        Effect.map((dir) => ({ _tag: "ok" as const, dir })),
        Effect.orElseSucceed(() => ({ _tag: "error" as const })),
      );
    });
    const lookupInRepo = Effect.fn("GitManager.worktreeOfBranch.lookupInRepo")(function* (
      repoCwd: string,
      ownCommonDir: string,
    ) {
      const listed = yield* gitCore.execute({
        operation: "GitManager.worktreeOfBranch",
        cwd: repoCwd,
        args: ["for-each-ref", "--format=%(refname)%00%(worktreepath)%00", refName],
        // Read raw English stderr directly: Git < 2.24 rejects %(worktreepath) with an unclassified error.
        env: { LC_ALL: "C", LANGUAGE: "C" },
        allowNonZeroExit: true,
      });
      let locate:
        | { readonly _tag: "no-branch" }
        | { readonly _tag: "not-checked-out" }
        | { readonly _tag: "candidate"; readonly worktree: string };
      if (listed.exitCode === 0) {
        // The pattern also matches refs under `<branch>/`, and a path may hold a newline.
        const fields = listed.stdout.split("\0").map((field) => field.replace(/^\n/, ""));
        const index = fields.findIndex((field, at) => at % 2 === 0 && field === refName);
        if (index === -1) {
          locate = { _tag: "no-branch" as const };
        } else {
          const worktree = fields[index + 1] ?? "";
          locate =
            worktree === ""
              ? { _tag: "not-checked-out" as const }
              : { _tag: "candidate" as const, worktree };
        }
      } else if (/unknown field name:\s*worktreepath/i.test(listed.stderr)) {
        const listedRef = yield* gitCore.execute({
          operation: "GitManager.worktreeOfBranch.ref",
          cwd: repoCwd,
          args: ["for-each-ref", "--format=%(refname)", refName],
        });
        if (!listedRef.stdout.split(/\r?\n/).includes(refName)) {
          locate = { _tag: "no-branch" as const };
        } else {
          const listedWorktrees = yield* gitCore.execute({
            operation: "GitManager.worktreeOfBranch.list",
            cwd: repoCwd,
            args: ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"],
          });
          const worktree = parsePorcelainWorktreeForRef(listedWorktrees.stdout, refName);
          locate =
            worktree === ""
              ? { _tag: "not-checked-out" as const }
              : { _tag: "candidate" as const, worktree };
        }
      } else {
        return yield* fail(`Could not inspect local branch ${branch}. Nothing was pushed.`);
      }
      if (locate._tag !== "candidate") return locate;
      // Git keeps the path of a worktree that was moved by hand, and anything may be there now.
      const candidateCommon = yield* commonDir(locate.worktree);
      if (candidateCommon._tag !== "ok" || ownCommonDir !== candidateCommon.dir) {
        return { _tag: "stale-worktree" as const, worktree: locate.worktree };
      }
      return { _tag: "found" as const, worktree: path.resolve(locate.worktree) };
    });

    const own = yield* commonDir(cwd);
    if (own._tag === "ok") {
      const outcome = yield* lookupInRepo(cwd, own.dir);
      if (outcome._tag === "found") return outcome.worktree;
      if (outcome._tag === "no-branch") {
        return yield* fail(`This repository has no local branch ${branch}. Nothing was pushed.`);
      }
      if (outcome._tag === "not-checked-out") {
        return yield* fail(
          `${branch} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`,
        );
      }
      return yield* fail(
        `${outcome.worktree}, where Git lists ${branch}, is not a worktree of this repository now. Nothing was pushed. Run git worktree repair or prune, then try again.`,
      );
    }
    if (own._tag === "error") {
      return yield* fail(
        `Could not verify the repository at ${cwd} before pushing ${branch}. Nothing was pushed.`,
      );
    }

    // A task-folder thread's root may not be a Git checkout; search the project's tracked repos.
    const project = yield* projects.getShell(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const trackedRoots: Array<{ readonly path: string; readonly common: string }> = [];
    const seenCommon = new Set<string>();
    for (const folder of project?.trackedFolders ?? []) {
      const common = yield* commonDir(folder.path);
      if (common._tag === "ok" && !seenCommon.has(common.dir)) {
        seenCommon.add(common.dir);
        trackedRoots.push({ path: folder.path, common: common.dir });
      }
    }
    if (trackedRoots.length === 0) {
      return yield* fail(
        `Could not verify the repository at ${cwd} before pushing ${branch}. Nothing was pushed.`,
      );
    }
    const outcomes = yield* Effect.forEach(trackedRoots, (root) =>
      lookupInRepo(root.path, root.common),
    );
    const found = outcomes.filter((outcome) => outcome._tag === "found");
    if (found.length === 1) return found[0]!.worktree;
    if (found.length > 1) {
      return yield* fail(
        `Multiple repositories in this project have ${branch} checked out (${found.map((entry) => entry.worktree).join(", ")}). Nothing was pushed.`,
      );
    }
    const stale = outcomes.find((outcome) => outcome._tag === "stale-worktree");
    if (stale !== undefined) {
      return yield* fail(
        `${stale.worktree}, where Git lists ${branch}, is not a worktree of this repository now. Nothing was pushed. Run git worktree repair or prune, then try again.`,
      );
    }
    if (outcomes.some((outcome) => outcome._tag === "not-checked-out")) {
      return yield* fail(
        `${branch} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`,
      );
    }
    return yield* fail(
      trackedRoots.length === 1
        ? `This repository has no local branch ${branch}. Nothing was pushed.`
        : `None of this project's repositories has local branch ${branch}. Nothing was pushed.`,
    );
  });
