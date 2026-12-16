// oxlint-disable effecttsgo/node-builtin-import -- builds real git repositories on disk with synchronous writes and git child processes
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HostProcess from "@onicode/shared/HostProcess";
import { expect } from "vite-plus/test";
import type { GitActionProgressEvent } from "@onicode/contracts";
import { GitCommandError } from "@onicode/contracts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as SharedCheckoutGuard from "./sharedCheckoutGuard.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as GitManager from "./GitManager.ts";
import {
  makeTempDir,
  makeDirectory,
  runGit,
  initRepo,
  createBareRemote,
  runStackedAction,
  preparePullRequestThread,
  makeManager,
  asThreadId,
  layerGitManagerTest,
} from "./GitManager.testkit.ts";

it.layer(layerGitManagerTest)("GitManager - checkout and worktrees", (it) => {
  const setUpLocalCheckoutPullRequest = Effect.fnUntraced(function* (
    reportedHead: (pullHead: string) => string | undefined = (pullHead) => pullHead,
    syncCheckoutWithPullHead = true,
    gitSpawnGate?: NonNullable<Parameters<typeof makeManager>[0]>["gitSpawnGate"],
  ) {
    const repoDir = yield* makeTempDir("onicode-git-manager-");
    yield* initRepo(repoDir);
    const remoteDir = yield* createBareRemote();
    yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
    yield* runGit(repoDir, ["checkout", "-b", "feature/pr-safe"]);
    NodeFS.writeFileSync(NodePath.join(repoDir, "pr.txt"), "first\n");
    yield* runGit(repoDir, ["add", "pr.txt"]);
    yield* runGit(repoDir, ["commit", "-m", "PR first"]);
    const firstCommit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    NodeFS.writeFileSync(NodePath.join(repoDir, "pr.txt"), "second\n");
    yield* runGit(repoDir, ["commit", "-am", "PR second"]);
    const pullHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/91/head"]);
    yield* runGit(repoDir, ["reset", "--hard", firstCommit]);
    const headSha = reportedHead(pullHead);
    const { manager, providerCalls } = yield* makeManager({
      ...(gitSpawnGate ? { gitSpawnGate } : {}),
      providerScenario: {
        pullRequest: {
          number: 91,
          title: "Safe checkout PR",
          url: "https://github.com/aislopware/sample-app/pull/91",
          baseRefName: "main",
          headRefName: "feature/pr-safe",
          state: "open",
          ...(headSha === undefined ? {} : { headSha }),
        },
        syncCheckoutWithPullHead,
      },
    });
    return { repoDir, manager, providerCalls, firstCommit, pullHead };
  });

  it.effect.each(["switch", "create-and-switch", "feature-branch", "commit"] as const)(
    "local PR checkout excludes a concurrent %s from a nested project with an alternate root",
    (operation) =>
      Effect.gen(function* () {
        const gate = {
          matches: (args: ReadonlyArray<string>) =>
            args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "HEAD^{commit}",
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest(
          (head) => head,
          false,
          gate,
        );
        const nestedCwd = NodePath.join(repoDir, "nested-project");
        yield* makeDirectory(nestedCwd);
        const mainCommit = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "main"]);
        const registry = yield* Layer.build(
          VcsDriverRegistry.layer.pipe(
            Layer.provide(VcsProjectConfig.layer),
            Layer.provide(VcsProcess.layer),
          ),
        );
        const handle = yield* Context.get(registry, VcsDriverRegistry.VcsDriverRegistry).resolve({
          cwd: repoDir,
        });
        const resolvedHandle = {
          ...handle,
          repository: { ...handle.repository, rootPath: `${handle.repository.rootPath}/.` },
        };
        const fileSystem = yield* FileSystem.FileSystem;
        const canonicalRoot = yield* fileSystem.realPath(resolvedHandle.repository.rootPath);
        const git = yield* GitVcsDriver.GitVcsDriver;
        const events: string[] = [];
        const workflows = yield* Effect.forEach([0, 1], () =>
          GitWorkflowService.make.pipe(
            Effect.provideService(SharedCheckoutGuard.SharedCheckoutGuard, {
              assertIdle: () => Effect.void,
              busyThreads: () => Effect.succeed([]),
            }),
            // Cache the real filesystem result so startImmediately reaches lease acquisition.
            Effect.provideService(FileSystem.FileSystem, {
              ...fileSystem,
              realPath: (root) =>
                root === resolvedHandle.repository.rootPath
                  ? Effect.succeed(canonicalRoot)
                  : fileSystem.realPath(root),
            }),
            Effect.provideService(GitManager.GitManager, {
              ...manager,
              runStackedAction: (input, options) =>
                Effect.sync(() => {
                  events.push(input.featureBranch ? "feature-branch" : "commit");
                  NodeFS.writeFileSync(
                    NodePath.join(repoDir, "second-client.txt"),
                    "second client\n",
                  );
                }).pipe(Effect.andThen(manager.runStackedAction(input, options))),
            }),
            Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, {
              ...Context.get(registry, VcsDriverRegistry.VcsDriverRegistry),
              resolve: ({ cwd }) => Effect.succeed(cwd === repoDir ? handle : resolvedHandle),
            }),
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              switchRef: (input) =>
                Effect.sync(() => events.push("switch")).pipe(Effect.andThen(git.switchRef(input))),
              createRef: (input) =>
                Effect.sync(() => events.push("create-and-switch")).pipe(
                  Effect.andThen(git.createRef(input)),
                ),
            }),
          ),
        );
        const preparing = yield* Effect.forkChild(
          workflows[0]!.preparePullRequestThread({ cwd: repoDir, reference: "91", mode: "local" }),
        );
        yield* Deferred.await(gate.reached);
        const switching = yield* Effect.forkChild(
          operation === "switch"
            ? workflows[1]!.switchRef({ cwd: nestedCwd, refName: "main" })
            : operation === "create-and-switch"
              ? workflows[1]!.createRef({
                  cwd: nestedCwd,
                  refName: "second-client",
                  switchRef: true,
                })
              : workflows[1]!.runStackedAction({
                  cwd: nestedCwd,
                  actionId: `second-client-${operation}`,
                  action: "commit",
                  featureBranch: operation === "feature-branch",
                  commitMessage: "Second client commit",
                }),
          { startImmediately: true },
        );
        // Both independent server workflows have started, but the second cannot touch Git yet.
        expect(events).toEqual([]);
        yield* Deferred.succeed(gate.release, undefined);
        const prepared = yield* Fiber.join(preparing);
        const switched = yield* Fiber.join(switching);
        expect(events).toEqual([operation]);
        expect(prepared).toMatchObject({ branch: "feature/pr-safe", isOnPullRequestHead: true });
        expect((yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim()).toBe(mainCommit);
        const pullBranch = operation === "commit" ? "feature/pr-safe^" : "feature/pr-safe";
        expect((yield* runGit(repoDir, ["rev-parse", pullBranch])).stdout.trim()).toBe(pullHead);
        expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe(
          operation === "switch"
            ? "main"
            : operation === "commit"
              ? "feature/pr-safe"
              : "branch" in switched
                ? switched.branch.name
                : "second-client",
        );
        if ("commit" in switched) {
          expect(switched.commit.status).toBe("created");
          expect((yield* runGit(repoDir, ["rev-parse", "HEAD^"])).stdout.trim()).toBe(pullHead);
        }
      }),
  );

  it.effect.each([false, true])(
    "local PR checkout refuses and preserves tracked edits (staged: %s)",
    (staged) =>
      Effect.gen(function* () {
        const { repoDir, manager, providerCalls, firstCommit } =
          yield* setUpLocalCheckoutPullRequest();
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "my unsaved edit\n");
        if (staged) {
          yield* runGit(repoDir, ["add", "README.md"]);
        }
        const beforeStatus = (yield* runGit(repoDir, ["status", "--porcelain"])).stdout;

        const error = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "91",
          mode: "local",
        }).pipe(Effect.flip);

        expect(error.message).toContain("uncommitted changes");
        expect(NodeFS.readFileSync(NodePath.join(repoDir, "README.md"), "utf8")).toBe(
          "my unsaved edit\n",
        );
        expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout).toBe(beforeStatus);
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(firstCommit);
        expect(providerCalls.some((call) => call.operation === "checkoutChangeRequest")).toBe(
          false,
        );
      }),
  );

  it.effect("local PR checkout refuses a diverged branch and keeps its extra commit", () =>
    Effect.gen(function* () {
      const { repoDir, manager, providerCalls } = yield* setUpLocalCheckoutPullRequest();
      NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
      yield* runGit(repoDir, ["add", "mine.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "My unpublished commit"]);
      const localCommit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["checkout", "main"]);

      const error = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "91",
        mode: "local",
      }).pipe(Effect.flip);

      // The host's fast-forward-only update fails rather than resetting the branch.
      expect(error.message).toContain("Host checkout failed");
      expect(providerCalls).toContainEqual({
        operation: "checkoutChangeRequest",
        reference: "91",
        force: false,
      });
      expect((yield* runGit(repoDir, ["rev-parse", "feature/pr-safe"])).stdout.trim()).toBe(
        localCommit,
      );
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(localCommit);
      expect(NodeFS.readFileSync(NodePath.join(repoDir, "mine.txt"), "utf8")).toBe("mine\n");
    }),
  );

  it.effect.each([false, true])(
    "local PR checkout lands cleanly (existing branch: %s)",
    (existing) =>
      Effect.gen(function* () {
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest();
        yield* runGit(repoDir, ["checkout", "main"]);
        if (!existing) {
          yield* runGit(repoDir, ["branch", "-D", "feature/pr-safe"]);
        }
        NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "keep me\n");

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "91",
          mode: "local",
        });

        expect(result).toMatchObject({
          branch: "feature/pr-safe",
          worktreePath: null,
          isOnPullRequestHead: true,
        });
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
        expect(NodeFS.readFileSync(NodePath.join(repoDir, "untracked.txt"), "utf8")).toBe(
          "keep me\n",
        );
        expect(
          (yield* runGit(repoDir, ["config", "branch.feature/pr-safe.oni-pull-request"])).stdout,
        ).toBe("https://github.com/aislopware/sample-app/pull/91\n");
      }),
  );

  it.effect("local PR checkout fast-forwards a branch the host's checkout only switched to", () =>
    Effect.gen(function* () {
      // Like Bitbucket or Forgejo without `force`: the existing branch is checked out as it was.
      const { repoDir, manager, firstCommit, pullHead } = yield* setUpLocalCheckoutPullRequest(
        (head) => head.slice(0, 12),
        false,
      );
      yield* runGit(repoDir, ["checkout", "main"]);
      expect((yield* runGit(repoDir, ["rev-parse", "feature/pr-safe"])).stdout.trim()).toBe(
        firstCommit,
      );

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "91",
        mode: "local",
      });

      expect(result).toMatchObject({ branch: "feature/pr-safe", isOnPullRequestHead: true });
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
    }),
  );

  it.effect(
    "local PR checkout keeps a branch that is ahead and reports it is not on the head",
    () =>
      Effect.gen(function* () {
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest();
        yield* runGit(repoDir, ["reset", "--hard", pullHead]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
        yield* runGit(repoDir, ["add", "mine.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "My unpublished commit"]);
        const localCommit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "main"]);

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "91",
          mode: "local",
        });

        expect(result).toMatchObject({ branch: "feature/pr-safe", isOnPullRequestHead: false });
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(localCommit);
        expect(NodeFS.readFileSync(NodePath.join(repoDir, "mine.txt"), "utf8")).toBe("mine\n");
      }),
  );

  it.effect.each([undefined, "0".repeat(40)])(
    "local PR checkout cannot confirm an unavailable provider head (%s)",
    (reportedHead) =>
      Effect.gen(function* () {
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest(
          () => reportedHead,
        );
        yield* runGit(repoDir, ["checkout", "main"]);

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "91",
          mode: "local",
        });

        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
        expect(result.isOnPullRequestHead).toBe(false);
      }),
  );

  it.effect(
    "restores same-repository upstream tracking after local PR checkout without a remote ref",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-upstream"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "upstream.txt"), "upstream\n");
        yield* runGit(repoDir, ["add", "upstream.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local upstream PR branch"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-upstream"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "feature/pr-local-upstream"]);
        yield* runGit(repoDir, [
          "update-ref",
          "-d",
          "refs/remotes/origin/feature/pr-local-upstream",
        ]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 65,
              title: "Local upstream PR",
              url: "https://github.com/aislopware/sample-app/pull/65",
              baseRefName: "main",
              headRefName: "feature/pr-local-upstream",
              state: "open",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "aislopware/sample-app",
              headRepositoryOwnerLogin: "aislopware",
            },
            repositoryCloneUrls: {
              "aislopware/sample-app": {
                url: remoteDir,
                sshUrl: remoteDir,
              },
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "65",
          mode: "local",
        });

        expect(result.worktreePath).toBeNull();
        expect(result.branch).toBe("feature/pr-local-upstream");
        expect(
          (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
        ).toBe("origin/feature/pr-local-upstream");
      }),
  );

  it.effect(
    "restores same-repository upstream tracking when provider omits head repository metadata",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-no-head-repo"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "no-head-repo.txt"), "upstream\n");
        yield* runGit(repoDir, ["add", "no-head-repo.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local PR branch without repo metadata"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-no-head-repo"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "feature/pr-local-no-head-repo"]);
        yield* runGit(repoDir, [
          "update-ref",
          "-d",
          "refs/remotes/origin/feature/pr-local-no-head-repo",
        ]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 66,
              title: "Local upstream PR without repo metadata",
              url: "https://github.com/aislopware/sample-app/pull/66",
              baseRefName: "main",
              headRefName: "feature/pr-local-no-head-repo",
              state: "open",
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "66",
          mode: "local",
        });

        expect(result.worktreePath).toBeNull();
        expect(result.branch).toBe("feature/pr-local-no-head-repo");
        expect(
          (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
        ).toBe("origin/feature/pr-local-no-head-repo");
      }),
  );

  it.effect("prepares a worktree from the head branch when the host has no pull ref", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/no-pull-ref"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "head.txt"), "head\n");
      yield* runGit(repoDir, ["add", "head.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Head without a pull ref"]);
      yield* runGit(repoDir, ["push", "origin", "feature/no-pull-ref"]);
      const headSha = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/no-pull-ref"]);
      const remoteUrl = "https://dev.azure.com/org/project/_git/repo";
      yield* runGit(repoDir, ["remote", "set-url", "origin", remoteUrl]);
      yield* runGit(repoDir, ["config", `url.${remoteDir}.insteadOf`, remoteUrl]);

      const { manager: otherRepositoryManager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 79,
            title: "Another repository's PR",
            url: "https://dev.azure.com/org/project/_git/other/pullrequest/79",
            baseRefName: "main",
            headRefName: "feature/no-pull-ref",
            state: "open",
            isCrossRepository: false,
          },
        },
      });
      yield* Effect.flip(
        preparePullRequestThread(otherRepositoryManager, {
          cwd: repoDir,
          reference: "79",
          mode: "worktree",
        }),
      );
      const { manager: mergedManager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 77,
            title: "Merged PR",
            url: "https://dev.azure.com/org/project/_git/repo/pullrequest/77",
            baseRefName: "main",
            headRefName: "feature/no-pull-ref",
            state: "merged",
            isCrossRepository: false,
          },
        },
      });
      yield* Effect.flip(
        preparePullRequestThread(mergedManager, {
          cwd: repoDir,
          reference: "77",
          mode: "worktree",
        }),
      );
      const localBranches = (yield* runGit(repoDir, ["branch", "--list"])).stdout;
      expect(localBranches).not.toContain("feature/no-pull-ref");

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 78,
            title: "Azure DevOps PR",
            url: "https://dev.azure.com/org/project/_git/repo/pullrequest/78",
            baseRefName: "main",
            headRefName: "feature/no-pull-ref",
            state: "open",
            isCrossRepository: false,
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "78",
        mode: "worktree",
      });

      expect(result.branch).toBe("feature/no-pull-ref");
      const worktreeHead = (yield* runGit(result.worktreePath as string, [
        "rev-parse",
        "HEAD",
      ])).stdout.trim();
      expect(worktreeHead).toBe(headSha);
      const upstream = (yield* runGit(result.worktreePath as string, [
        "rev-parse",
        "--abbrev-ref",
        "@{upstream}",
      ])).stdout.trim();
      expect(upstream).toBe("origin/feature/no-pull-ref");
    }),
  );

  it.effect("refuses a worktree PR thread from an untracked folder before asking the host", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const projectDir = NodePath.join(repoDir, "scratch");
      NodeFS.mkdirSync(projectDir);
      NodeFS.writeFileSync(NodePath.join(projectDir, "notes.txt"), "mine\n");
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 80,
            title: "Fork head",
            url: "https://github.com/aislopware/sample-app/pull/80",
            baseRefName: "main",
            headRefName: "feature/fork",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "fork/sample-app",
            headRepositoryOwnerLogin: "fork",
          },
        },
      });

      const error = yield* preparePullRequestThread(manager, {
        cwd: projectDir,
        reference: "80",
        mode: "worktree",
      }).pipe(Effect.flip);

      expect(error.message).toContain("is not tracked by the Git repository");
      expect(providerCalls).toEqual([]);
      expect((yield* runGit(repoDir, ["remote"])).stdout).toBe("");
    }),
  );

  it.effect.each([{ blocker: null }, { blocker: "onicode" }, { blocker: "onicode/pr-81" }])(
    "preserves fork upstream tracking when preparing a worktree PR thread (local branch $blocker)",
    ({ blocker }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-fork"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "fork.txt"), "fork\n");
        yield* runGit(repoDir, ["add", "fork.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fork PR branch"]);
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "feature/pr-fork"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        const mainHead = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
        // A local branch owning a parent of the generated `onicode/pr-<n>/<head>` ref must not block checkout.
        if (blocker !== null) yield* runGit(repoDir, ["branch", blocker]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 81,
              title: "Fork PR",
              url: "https://github.com/aislopware/sample-app/pull/81",
              baseRefName: "main",
              headRefName: "feature/pr-fork",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "octocat/sample-app",
              headRepositoryOwnerLogin: "octocat",
            },
            repositoryCloneUrls: {
              "octocat/sample-app": {
                url: forkDir,
                sshUrl: forkDir,
              },
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "81",
          mode: "worktree",
        });

        expect(result.worktreePath).not.toBeNull();
        const upstreamRef = (yield* runGit(result.worktreePath as string, [
          "rev-parse",
          "--abbrev-ref",
          "@{upstream}",
        ])).stdout.trim();
        expect(upstreamRef).toBe("fork-seed/feature/pr-fork");
        expect(upstreamRef.startsWith("origin/")).toBe(false);
        expect(
          (yield* runGit(result.worktreePath as string, [
            "config",
            "--get",
            "remote.fork-seed.url",
          ])).stdout.trim(),
        ).toBe(forkDir);
        expect(
          (yield* runGit(result.worktreePath as string, ["rev-parse", "HEAD"])).stdout.trim(),
        ).toBe((yield* runGit(repoDir, ["rev-parse", "fork-seed/feature/pr-fork"])).stdout.trim());
        if (blocker !== null) {
          expect(
            (yield* runGit(repoDir, ["rev-parse", `refs/heads/${blocker}`])).stdout.trim(),
          ).toBe(mainHead);
        }
      }),
  );

  it.effect.each([
    { headRef: "kept", sourceBranch: "advanced", opens: true },
    { headRef: "expired", sourceBranch: "at the head", opens: true },
    { headRef: "expired", sourceBranch: "advanced", opens: true },
    { headRef: "expired", sourceBranch: "rewritten", opens: false },
  ] as const)(
    "starts a closed fork PR worktree at the recorded head (head ref $headRef, source branch $sourceBranch)",
    ({ headRef, sourceBranch, opens }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        // The author's clone, so this repository holds none of the pull request's commits.
        const authorDir = yield* makeTempDir("onicode-git-author-");
        yield* initRepo(authorDir);
        yield* runGit(authorDir, ["checkout", "-b", "feature/pr-closed"]);
        NodeFS.writeFileSync(NodePath.join(authorDir, "closed.txt"), "closed\n");
        yield* runGit(authorDir, ["add", "closed.txt"]);
        yield* runGit(authorDir, ["commit", "-m", "Head at closure"]);
        const headSha = (yield* runGit(authorDir, ["rev-parse", "HEAD"])).stdout.trim();
        if (headRef === "kept") {
          yield* runGit(authorDir, ["push", originDir, "HEAD:refs/pull/82/head"]);
        }
        if (sourceBranch !== "at the head") {
          NodeFS.writeFileSync(NodePath.join(authorDir, "closed.txt"), "later\n");
          yield* runGit(authorDir, [
            "commit",
            "-a",
            ...(sourceBranch === "rewritten" ? ["--amend"] : []),
            "-m",
            "Pushed after closure",
          ]);
        }
        yield* runGit(authorDir, ["push", forkDir, "feature/pr-closed"]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 82,
              title: "Closed fork PR",
              url: "https://github.com/aislopware/sample-app/pull/82",
              baseRefName: "main",
              headRefName: "feature/pr-closed",
              state: "closed",
              headSha,
              isCrossRepository: true,
              headRepositoryNameWithOwner: "octocat/sample-app",
              headRepositoryOwnerLogin: "octocat",
            },
            repositoryCloneUrls: {
              "octocat/sample-app": { url: forkDir, sshUrl: forkDir },
            },
          },
        });

        const preparing = preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "82",
          mode: "worktree",
        });

        if (!opens) {
          yield* Effect.flip(preparing);
          expect((yield* runGit(repoDir, ["branch", "--list", "onicode/*"])).stdout).toBe("");
          return;
        }
        const prepared = yield* preparing;
        expect(prepared.isOnPullRequestHead).toBe(true);
        expect(
          (yield* runGit(prepared.worktreePath as string, ["rev-parse", "HEAD"])).stdout.trim(),
        ).toBe(headSha);
      }),
  );

  it.effect.each([
    { localBranch: "ahead", expectedHead: "local", isOnPullRequestHead: false },
    { localBranch: "behind", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "rewritten", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "rewritten-fetched", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "wrong-ref", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "stale-head", expectedHead: "local", isOnPullRequestHead: false },
    { localBranch: "settled-head", expectedHead: "local", isOnPullRequestHead: true },
    { localBranch: "settled-moved", expectedHead: "local", isOnPullRequestHead: false },
    { localBranch: "checkout-race", expectedHead: "pull request", isOnPullRequestHead: true },
  ] as const)(
    "moves an existing PR branch into a new worktree only when nothing is lost ($localBranch)",
    ({ localBranch, expectedHead, isOnPullRequestHead }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const settledHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-existing"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "existing.txt"), "pushed\n");
        yield* runGit(repoDir, ["add", "existing.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Pushed PR commit"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-existing"]);
        if (localBranch === "ahead") {
          NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
          yield* runGit(repoDir, ["add", "mine.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "My unpublished commit"]);
        } else if (localBranch !== "settled-moved" && !localBranch.startsWith("rewritten")) {
          yield* runGit(repoDir, ["checkout", "-b", "author-push"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "authored.txt"), "authored\n");
          yield* runGit(repoDir, ["add", "authored.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "New PR head commit"]);
          yield* runGit(repoDir, ["push", "origin", "author-push:feature/pr-existing"]);
        } else if (localBranch !== "settled-moved") {
          const staleHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
          yield* runGit(repoDir, ["checkout", "-b", "author-rewrite"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "existing.txt"), "rewritten\n");
          yield* runGit(repoDir, ["add", "existing.txt"]);
          yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten PR head"]);
          yield* runGit(repoDir, [
            "push",
            "--force",
            "origin",
            "author-rewrite:feature/pr-existing",
          ]);
          if (localBranch === "rewritten") {
            yield* runGit(repoDir, [
              "update-ref",
              "refs/remotes/origin/feature/pr-existing",
              staleHead,
            ]);
          }
        }
        const localHead = (yield* runGit(repoDir, [
          "rev-parse",
          "feature/pr-existing",
        ])).stdout.trim();
        const pullHead = (yield* runGit(repoDir, [
          "ls-remote",
          "origin",
          "refs/heads/feature/pr-existing",
        ])).stdout.split("\t")[0];
        yield* runGit(repoDir, ["checkout", "main"]);

        if (localBranch === "wrong-ref") {
          yield* runGit(repoDir, ["push", "origin", "main:refs/pull/88/head"]);
        }
        const gate = {
          matches: (args: ReadonlyArray<string>) =>
            args[0] === "fetch" &&
            args.some((arg) => arg.startsWith("+refs/heads/feature/pr-existing:")),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { manager } = yield* makeManager({
          ...(localBranch === "checkout-race" ? { gitSpawnGate: gate } : {}),
          providerScenario: {
            pullRequest: {
              number: 88,
              title: "Existing branch PR",
              url: "https://github.com/aislopware/sample-app/pull/88",
              baseRefName: "main",
              headRefName: "feature/pr-existing",
              state: localBranch.startsWith("settled") ? "merged" : "open",
              headSha:
                localBranch === "settled-moved"
                  ? settledHead
                  : localBranch.endsWith("-head")
                    ? localHead
                    : pullHead,
              isCrossRepository: false,
              headRepositoryNameWithOwner: "aislopware/sample-app",
              headRepositoryOwnerLogin: "aislopware",
            },
            repositoryCloneUrls: {
              "aislopware/sample-app": { url: remoteDir, sshUrl: remoteDir },
            },
          },
        });

        const preparing = yield* Effect.forkChild(
          preparePullRequestThread(manager, {
            cwd: repoDir,
            reference: "88",
            mode: "worktree",
          }),
        );
        if (localBranch === "checkout-race") {
          yield* Deferred.await(gate.reached);
          const checkout = yield* runGit(repoDir, ["checkout", "feature/pr-existing"], true);
          yield* Deferred.succeed(gate.release, undefined);
          expect(checkout.exitCode).not.toBe(0);
          expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe("main");
        }
        const result = yield* Fiber.join(preparing);

        const head = expectedHead === "local" ? localHead : pullHead;
        expect((yield* runGit(repoDir, ["rev-parse", "feature/pr-existing"])).stdout.trim()).toBe(
          head,
        );
        expect(
          (yield* runGit(result.worktreePath as string, ["rev-parse", "HEAD"])).stdout.trim(),
        ).toBe(head);
        expect(result).toMatchObject({ branch: "feature/pr-existing", isOnPullRequestHead });
      }),
  );

  it.effect.each(["adds", "removes"] as const)(
    "checks out the submodules of the head an existing PR branch moves onto (head %s one)",
    (headChange) =>
      Effect.gen(function* () {
        const submoduleDir = yield* makeTempDir("onicode-git-submodule-");
        yield* initRepo(submoduleDir);
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-existing"]);
        if (headChange === "removes") {
          yield* runGit(repoDir, ["submodule", "add", submoduleDir, "shared"]);
          yield* runGit(repoDir, ["commit", "-m", "Add shared submodule"]);
        }
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-existing"]);
        yield* runGit(repoDir, ["checkout", "-b", "author-push"]);
        if (headChange === "adds") {
          yield* runGit(repoDir, ["submodule", "add", submoduleDir, "shared"]);
          yield* runGit(repoDir, ["commit", "-m", "Add shared submodule"]);
        } else {
          yield* runGit(repoDir, ["rm", "shared"]);
          yield* runGit(repoDir, ["commit", "-m", "Remove shared submodule"]);
        }
        yield* runGit(repoDir, ["push", "origin", "author-push:feature/pr-existing"]);
        const pullHead = (yield* runGit(repoDir, ["rev-parse", "author-push"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "main"]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 89,
              title: "Submodule PR",
              headSha: pullHead,
              url: "https://github.com/aislopware/sample-app/pull/89",
              baseRefName: "main",
              headRefName: "feature/pr-existing",
              state: "open",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "aislopware/sample-app",
              headRepositoryOwnerLogin: "aislopware",
            },
            repositoryCloneUrls: {
              "aislopware/sample-app": { url: remoteDir, sshUrl: remoteDir },
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "89",
          mode: "worktree",
        });

        const worktreePath = result.worktreePath as string;
        expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
        expect(NodeFS.existsSync(NodePath.join(worktreePath, "shared", "README.md"))).toBe(
          headChange === "adds",
        );
        expect((yield* runGit(worktreePath, ["status", "--porcelain"])).stdout).toBe("");
        expect(result).toMatchObject({ isOnPullRequestHead: true });
      }).pipe(
        // Git refuses `file:` submodule transports by default (CVE-2022-39253) and ignores
        // repo-level config for it, so a local fixture needs the env allowance.
        (effect) =>
          Effect.flatMap(HostProcess.Environment, (env) =>
            effect.pipe(
              Effect.provideService(HostProcess.Environment, {
                ...env,
                GIT_ALLOW_PROTOCOL: "file",
              }),
            ),
          ),
      ),
  );

  it.effect.each([false, true])(
    "refreshes a reused PR worktree onto the updated pull request head unless a thread works there (busy: %s)",
    (busy) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-reused-stale"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "stale.txt"), "stale\n");
        yield* runGit(repoDir, ["add", "stale.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Reused stale PR branch"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-reused-stale"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        const worktreePath = NodePath.join(
          repoDir,
          "..",
          `pr-reused-stale-${NodePath.basename(repoDir)}`,
        );
        yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-reused-stale"]);

        yield* runGit(repoDir, ["checkout", "-b", "author-push", "origin/feature/pr-reused-stale"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "authored.txt"), "authored\n");
        yield* runGit(repoDir, ["add", "authored.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "New PR head commit"]);
        yield* runGit(repoDir, ["push", "origin", "author-push:feature/pr-reused-stale"]);
        const updatedHead = (yield* runGit(repoDir, ["rev-parse", "author-push"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "main"]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 84,
              title: "Reused stale PR",
              url: "https://github.com/aislopware/sample-app/pull/84",
              baseRefName: "main",
              headRefName: "feature/pr-reused-stale",
              state: "open",
            },
          },
        });

        const staleHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
        const guarded: Array<string> = [];
        const result = yield* manager.preparePullRequestThread(
          { cwd: repoDir, reference: "84", mode: "worktree" },
          {
            guardCheckoutMove: (checkout, effect) => {
              guarded.push(NodeFS.realpathSync.native(checkout));
              return busy
                ? Effect.fail(
                    new GitCommandError({
                      operation: "test",
                      command: "git checkout",
                      cwd: checkout,
                      detail: "busy",
                    }),
                  )
                : effect;
            },
          },
        );

        expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
          NodeFS.realpathSync.native(worktreePath),
        );
        expect(result.branch).toBe("feature/pr-reused-stale");
        expect(guarded).toEqual([NodeFS.realpathSync.native(worktreePath)]);
        expect(result.isOnPullRequestHead).toBe(!busy);
        expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
          busy ? staleHead : updatedHead,
        );
      }),
  );

  it.effect.each([
    { state: "open", recordedHead: "none", expectedHead: "updated", onTarget: true },
    { state: "open", recordedHead: "stale", expectedHead: "updated", onTarget: true },
    { state: "merged", recordedHead: "stale", expectedHead: "stale", onTarget: true },
    { state: "merged", recordedHead: "missing", expectedHead: "stale", onTarget: false },
    { state: "merged", recordedHead: "none", expectedHead: "stale", onTarget: false },
  ] as const)(
    "moves a reused $state PR worktree without a head ref to the $expectedHead head (recorded head: $recordedHead)",
    ({ state, recordedHead, expectedHead, onTarget }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-reused-stale"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "stale.txt"), "stale\n");
        yield* runGit(repoDir, ["add", "stale.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Reused stale PR branch"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-reused-stale"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        const worktreePath = NodePath.join(
          repoDir,
          "..",
          `pr-reused-stale-${NodePath.basename(repoDir)}`,
        );
        yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-reused-stale"]);
        const staleHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

        yield* runGit(repoDir, ["checkout", "-b", "author-push", "origin/feature/pr-reused-stale"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "authored.txt"), "authored\n");
        yield* runGit(repoDir, ["add", "authored.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "New PR head commit"]);
        yield* runGit(repoDir, ["push", "origin", "author-push:feature/pr-reused-stale"]);
        const updatedHead = (yield* runGit(repoDir, ["rev-parse", "author-push"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "main"]);
        const heads = { stale: staleHead, updated: updatedHead, missing: "f".repeat(40) };

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 84,
              title: "Reused stale PR",
              url: "https://github.com/aislopware/sample-app/pull/84",
              baseRefName: "main",
              headRefName: "feature/pr-reused-stale",
              state,
              ...(recordedHead === "none" ? {} : { headSha: heads[recordedHead] }),
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "84",
          mode: "worktree",
        });

        expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
          NodeFS.realpathSync.native(worktreePath),
        );
        expect(result.branch).toBe("feature/pr-reused-stale");
        expect(result.isOnPullRequestHead).toBe(onTarget);
        expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
          heads[expectedHead],
        );
      }),
  );

  it.effect(
    "keeps a reused open PR worktree without a head ref off an unrelated nested upstream",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "local.txt"), "local\n");
        yield* runGit(repoDir, ["add", "local.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local PR worktree commit"]);
        const localHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "-b", "pr-head-commit", "fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "head.txt"), "head\n");
        yield* runGit(repoDir, ["add", "head.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Cached PR head commit"]);
        yield* runGit(repoDir, ["push", "origin", "pr-head-commit:fix"]);
        const prHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "-b", "release-fix-commit", "fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "release-fix.txt"), "release-fix\n");
        yield* runGit(repoDir, ["add", "release-fix.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Unrelated nested branch commit"]);
        yield* runGit(repoDir, ["push", "origin", "release-fix-commit:release/fix"]);
        yield* runGit(repoDir, ["fetch", "origin"]);
        // Delete refs/heads/fix on the remote so best-effort upstream fetch fails while cached refs remain.
        yield* runGit(repoDir, ["push", "origin", ":fix"]);
        yield* runGit(repoDir, ["update-ref", "refs/remotes/origin/fix", prHead]);
        yield* runGit(repoDir, ["checkout", "main"]);
        const worktreePath = NodePath.join(
          repoDir,
          "..",
          `pr-reused-nested-upstream-${NodePath.basename(repoDir)}`,
        );
        yield* runGit(repoDir, ["worktree", "add", worktreePath, "fix"]);
        yield* runGit(worktreePath, ["config", "branch.fix.remote", "origin"]);
        yield* runGit(worktreePath, ["config", "branch.fix.merge", "refs/heads/release/fix"]);
        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 85,
              title: "Nested upstream PR",
              url: "https://github.com/aislopware/sample-app/pull/85",
              baseRefName: "main",
              headRefName: "fix",
              state: "open",
            },
          },
        });
        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "85",
          mode: "worktree",
        });
        expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
          NodeFS.realpathSync.native(worktreePath),
        );
        expect(result.branch).toBe("fix");
        expect(result.isOnPullRequestHead).toBe(false);
        expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(localHead);
      }),
  );

  it.effect("resets a clean reused PR worktree onto a force-pushed pull request head", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-force-pushed"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "force-pushed.txt"), "first\n");
      yield* runGit(repoDir, ["add", "force-pushed.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Force-pushed PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-force-pushed"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-force-pushed-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-force-pushed"]);
      const staleHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

      yield* runGit(repoDir, ["checkout", "-b", "author-rewrite", "feature/pr-force-pushed"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "force-pushed.txt"), "rewritten\n");
      yield* runGit(repoDir, ["add", "force-pushed.txt"]);
      yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten PR head"]);
      yield* runGit(repoDir, [
        "push",
        "--force",
        "origin",
        "author-rewrite:feature/pr-force-pushed",
      ]);
      const rewrittenHead = (yield* runGit(repoDir, ["rev-parse", "author-rewrite"])).stdout.trim();
      yield* runGit(repoDir, [
        "update-ref",
        "refs/remotes/origin/feature/pr-force-pushed",
        staleHead,
      ]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 86,
            title: "Force-pushed PR",
            url: "https://github.com/aislopware/sample-app/pull/86",
            baseRefName: "main",
            headRefName: "feature/pr-force-pushed",
            state: "open",
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "86",
        mode: "worktree",
      });

      expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
        NodeFS.realpathSync.native(worktreePath),
      );
      expect(result.isOnPullRequestHead).toBe(true);
      expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
        rewrittenHead,
      );
      expect(
        NodeFS.readFileSync(NodePath.join(worktreePath, "force-pushed.txt"), "utf8").replace(
          /\r\n/g,
          "\n",
        ),
      ).toBe("rewritten\n");
    }),
  );

  it.effect("keeps a reused PR worktree that carries its own commit off the rewritten head", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-commit"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "local-commit.txt"), "first\n");
      yield* runGit(repoDir, ["add", "local-commit.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Local commit PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-commit"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-local-commit-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-local-commit"]);
      const upstreamHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

      yield* runGit(repoDir, ["checkout", "-b", "local-commit-rewrite", "feature/pr-local-commit"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "local-commit.txt"), "rewritten\n");
      yield* runGit(repoDir, ["add", "local-commit.txt"]);
      yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten local commit head"]);
      yield* runGit(repoDir, [
        "push",
        "--force",
        "origin",
        "local-commit-rewrite:feature/pr-local-commit",
      ]);
      yield* runGit(repoDir, [
        "update-ref",
        "refs/remotes/origin/feature/pr-local-commit",
        upstreamHead,
      ]);
      yield* runGit(repoDir, ["checkout", "main"]);

      NodeFS.writeFileSync(NodePath.join(worktreePath, "thread-work.txt"), "thread work\n");
      yield* runGit(worktreePath, ["add", "thread-work.txt"]);
      yield* runGit(worktreePath, ["commit", "-m", "Work done in the reused worktree"]);
      const worktreeHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

      const setupCalls: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput[] = [];
      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 87,
            title: "Local commit PR",
            url: "https://github.com/aislopware/sample-app/pull/87",
            baseRefName: "main",
            headRefName: "feature/pr-local-commit",
            state: "open",
          },
        },
        setupScriptRunner: {
          runForThread: (setupInput) =>
            Effect.sync(() => {
              setupCalls.push(setupInput);
              return { status: "no-script" as const };
            }),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "87",
        mode: "worktree",
        threadId: asThreadId("thread-pr-local-commit"),
      });

      expect(result.isOnPullRequestHead).toBe(false);
      expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(worktreeHead);
      expect(NodeFS.existsSync(NodePath.join(worktreePath, "thread-work.txt"))).toBe(true);
      expect(setupCalls).toHaveLength(0);
    }),
  );

  it.effect("keeps a dirty reused PR worktree off the rewritten pull request head", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-dirty-worktree"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "dirty.txt"), "first\n");
      yield* runGit(repoDir, ["add", "dirty.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Dirty worktree PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-dirty-worktree"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-dirty-worktree-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-dirty-worktree"]);
      const staleHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

      yield* runGit(repoDir, ["checkout", "-b", "dirty-rewrite", "feature/pr-dirty-worktree"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "dirty.txt"), "rewritten\n");
      yield* runGit(repoDir, ["add", "dirty.txt"]);
      yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten dirty head"]);
      yield* runGit(repoDir, [
        "push",
        "--force",
        "origin",
        "dirty-rewrite:feature/pr-dirty-worktree",
      ]);
      yield* runGit(repoDir, [
        "update-ref",
        "refs/remotes/origin/feature/pr-dirty-worktree",
        staleHead,
      ]);
      yield* runGit(repoDir, ["checkout", "main"]);

      NodeFS.writeFileSync(NodePath.join(worktreePath, "dirty.txt"), "uncommitted edit\n");

      const setupCalls: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput[] = [];
      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 89,
            title: "Dirty worktree PR",
            url: "https://github.com/aislopware/sample-app/pull/89",
            baseRefName: "main",
            headRefName: "feature/pr-dirty-worktree",
            state: "open",
          },
        },
        setupScriptRunner: {
          runForThread: (setupInput) =>
            Effect.sync(() => {
              setupCalls.push(setupInput);
              return { status: "no-script" as const };
            }),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "89",
        mode: "worktree",
        threadId: asThreadId("thread-pr-dirty-worktree"),
      });

      expect(result.isOnPullRequestHead).toBe(false);
      expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(staleHead);
      expect(NodeFS.readFileSync(NodePath.join(worktreePath, "dirty.txt"), "utf8")).toBe(
        "uncommitted edit\n",
      );
      expect(setupCalls).toHaveLength(0);
    }),
  );

  it.effect.each([
    { isCrossRepository: false, padding: 0 },
    { isCrossRepository: false, padding: 110 },
    { isCrossRepository: true, padding: 0 },
    { isCrossRepository: true, padding: 110 },
  ])(
    "reuses an existing PR worktree with $padding preceding matching branches (fork: $isCrossRepository)",
    ({ isCrossRepository, padding }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const forkDir = isCrossRepository ? yield* createBareRemote() : null;
        if (forkDir) {
          yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
          yield* runGit(repoDir, ["push", "fork-seed", "main:pr-pagination"]);
        }
        const headBranch = "pr-pagination";
        const localBranch = isCrossRepository ? "onicode/pr-78/pr-pagination" : headBranch;
        yield* runGit(repoDir, ["branch", localBranch]);
        yield* runGit(repoDir, ["push", "origin", `${localBranch}:refs/pull/78/head`]);
        const worktreePath = NodePath.join(repoDir, "existing-pr");
        yield* runGit(repoDir, ["worktree", "add", worktreePath, localBranch]);
        for (let index = 0; index < padding; index++) {
          yield* runGit(repoDir, [
            "branch",
            `a-padding-${String(index).padStart(3, "0")}/${localBranch}`,
          ]);
        }
        const git = yield* GitVcsDriver.GitVcsDriver;
        const page = yield* git.listRefs({
          cwd: repoDir,
          refKind: "local",
          // Partial, since an exact match always leads the page.
          query: "pagination",
          refresh: true,
        });
        expect(page.nextCursor !== null).toBe(padding > 0);
        expect(page.refs.some((ref) => ref.name === localBranch)).toBe(padding === 0);
        const { manager } = yield* makeManager({
          providerScenario: {
            repositoryCloneUrls: forkDir
              ? { "contributor/sample-app": { url: forkDir, sshUrl: forkDir } }
              : {},
            pullRequest: {
              number: 78,
              title: "Paginated PR worktree",
              url: "https://github.com/aislopware/sample-app/pull/78",
              baseRefName: "main",
              headRefName: headBranch,
              state: "open",
              isCrossRepository,
              ...(isCrossRepository
                ? {
                    headRepositoryNameWithOwner: "contributor/sample-app",
                    headRepositoryOwnerLogin: "contributor",
                  }
                : {}),
            },
          },
        });

        // Fetching directly into this checked-out branch would fail with git exit 128.
        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "78",
          mode: "worktree",
        });
        expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
          NodeFS.realpathSync.native(worktreePath),
        );
        expect(result.branch).toBe(localBranch);
        expect(result.isOnPullRequestHead).toBe(true);
        expect((yield* runGit(worktreePath, ["branch", "--show-current"])).stdout.trim()).toBe(
          localBranch,
        );
      }),
  );

  it.effect("refreshes a reused PR worktree without an upstream while another fetch runs", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-ref-only"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "ref-only.txt"), "ref only\n");
      yield* runGit(repoDir, ["add", "ref-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Pull ref only PR branch"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/90/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/pr-ref-only"]);

      let reopening = false;
      const gate = {
        matches: (args: ReadonlyArray<string>) =>
          reopening && args[0] === "fetch" && args.some((arg) => arg.includes("refs/pull/90/head")),
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({
        gitSpawnGate: gate,
        providerScenario: {
          pullRequest: {
            number: 90,
            title: "Pull ref only PR",
            url: "https://github.com/aislopware/sample-app/pull/90",
            baseRefName: "main",
            headRefName: "feature/pr-ref-only",
            state: "open",
          },
        },
      });

      const created = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "90",
        mode: "worktree",
      });
      const worktreePath = created.worktreePath as string;
      expect(
        (yield* runGit(worktreePath, ["rev-parse", "--abbrev-ref", "@{upstream}"], true)).exitCode,
      ).not.toBe(0);

      yield* runGit(repoDir, ["fetch", "origin", "refs/pull/90/head"]);
      yield* runGit(repoDir, ["checkout", "-b", "ref-only-author", "FETCH_HEAD"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "ref-only.txt"), "ref only again\n");
      yield* runGit(repoDir, ["add", "ref-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "New pull ref head"]);
      yield* runGit(repoDir, ["push", "origin", "ref-only-author:refs/pull/90/head"]);
      const updatedHead = (yield* runGit(repoDir, ["rev-parse", "ref-only-author"])).stdout.trim();
      NodeFS.writeFileSync(NodePath.join(repoDir, "ref-only.txt"), "changes from PR 91\n");
      yield* runGit(repoDir, ["commit", "-am", "Another pull request"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/91/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      reopening = true;
      const preparing = yield* Effect.forkChild(
        preparePullRequestThread(manager, { cwd: repoDir, reference: "90", mode: "worktree" }),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(worktreePath, ["fetch", "origin", "refs/pull/91/head"]);
      yield* Deferred.succeed(gate.release, undefined);
      const result = yield* Fiber.join(preparing);

      expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
        NodeFS.realpathSync.native(worktreePath),
      );
      expect(result.isOnPullRequestHead).toBe(true);
      expect(NodeFS.readFileSync(NodePath.join(worktreePath, "ref-only.txt"), "utf8")).toBe(
        "ref only again\n",
      );
      expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(updatedHead);
    }),
  );

  it.effect("creates a merge request worktree from the host's own head ref", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/mr-ref-only"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "mr.txt"), "merge request\n");
      yield* runGit(repoDir, ["add", "mr.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Merge request ref only"]);
      const head = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/merge-requests/93/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/mr-ref-only"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          kind: "gitlab",
          pullRequest: {
            number: 93,
            title: "Merge request ref only",
            url: "https://gitlab.com/aislopware/sample-app/-/merge_requests/93",
            baseRefName: "main",
            headRefName: "feature/mr-ref-only",
            state: "open",
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "93",
        mode: "worktree",
      });

      expect(result.isOnPullRequestHead).toBe(true);
      expect(
        (yield* runGit(result.worktreePath as string, ["rev-parse", "HEAD"])).stdout.trim(),
      ).toBe(head);
    }),
  );

  it.effect("opens a fork PR in its own worktree when another worktree holds its head name", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "fork-main-collision"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "contributor.txt"), "contributor\n");
      yield* runGit(repoDir, ["add", "contributor.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Contributor commit on the fork main"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "fork-main-collision:main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/root-work", "main"]);
      const mainWorktreePath = NodePath.join(
        repoDir,
        "..",
        `local-main-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", mainWorktreePath, "main"]);
      const localMainBefore = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
      const contributorHead = (yield* runGit(repoDir, [
        "rev-parse",
        "fork-main-collision",
      ])).stdout.trim();

      const setupCalls: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput[] = [];
      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 94,
            title: "Fork main collision PR",
            url: "https://github.com/aislopware/sample-app/pull/94",
            baseRefName: "main",
            headRefName: "main",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "octocat/sample-app",
            headRepositoryOwnerLogin: "octocat",
          },
          repositoryCloneUrls: {
            "octocat/sample-app": {
              url: forkDir,
              sshUrl: forkDir,
            },
          },
        },
        setupScriptRunner: {
          runForThread: (setupInput) =>
            Effect.sync(() => {
              setupCalls.push(setupInput);
              return { status: "no-script" as const };
            }),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "94",
        mode: "worktree",
        threadId: asThreadId("thread-pr-fork-main-collision"),
      });

      expect((yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim()).toBe(localMainBefore);
      expect((yield* runGit(mainWorktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
        localMainBefore,
      );
      expect(NodeFS.existsSync(NodePath.join(mainWorktreePath, "contributor.txt"))).toBe(false);
      expect(
        (yield* runGit(mainWorktreePath, [
          "rev-parse",
          "--abbrev-ref",
          "@{upstream}",
        ])).stdout.trim(),
      ).toBe("origin/main");
      expect((yield* runGit(mainWorktreePath, ["branch", "--show-current"])).stdout.trim()).toBe(
        "main",
      );
      expect(result.branch).toBe("onicode/pr-94/main");
      expect(result.worktreePath).not.toBeNull();
      const prWorktreePath = result.worktreePath ?? "";
      expect(NodeFS.realpathSync.native(prWorktreePath)).not.toBe(
        NodeFS.realpathSync.native(mainWorktreePath),
      );
      expect((yield* runGit(prWorktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
        contributorHead,
      );
      expect(result.isOnPullRequestHead).toBe(true);
      expect(setupCalls).toHaveLength(1);

      yield* (yield* GitVcsDriver.GitVcsDriver).pullCurrentBranch(mainWorktreePath);
      expect((yield* runGit(mainWorktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
        localMainBefore,
      );
    }),
  );

  it.effect("reuses an existing PR worktree and restores fork upstream tracking", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-reused-fork"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "reused-fork.txt"), "reused fork\n");
      yield* runGit(repoDir, ["add", "reused-fork.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Reused fork PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "feature/pr-reused-fork"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-reused-fork-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, [
        "worktree",
        "add",
        "-b",
        "onicode/pr-83/feature/pr-reused-fork",
        worktreePath,
        "feature/pr-reused-fork",
      ]);
      yield* runGit(worktreePath, ["branch", "--unset-upstream"], true);

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 83,
            title: "Reused Fork PR",
            url: "https://github.com/aislopware/sample-app/pull/83",
            baseRefName: "main",
            headRefName: "feature/pr-reused-fork",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "octocat/sample-app",
            headRepositoryOwnerLogin: "octocat",
          },
          repositoryCloneUrls: {
            "octocat/sample-app": {
              url: forkDir,
              sshUrl: forkDir,
            },
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "83",
        mode: "worktree",
      });

      expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
        NodeFS.realpathSync.native(worktreePath),
      );
      expect(result.branch).toBe("onicode/pr-83/feature/pr-reused-fork");
      expect((yield* runGit(worktreePath, ["branch", "--show-current"])).stdout.trim()).toBe(
        result.branch,
      );
      expect(
        (yield* runGit(worktreePath, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
      ).toBe("fork-seed/feature/pr-reused-fork");
    }),
  );

  it.effect("keeps another branch's upstream when a reused PR worktree switches branches", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["branch", "feature/pr-switched"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-switched"]);
      yield* runGit(repoDir, ["push", "origin", "feature/pr-switched:refs/pull/91/head"]);
      yield* runGit(repoDir, ["branch", "separate-work"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "separate-work"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-switched-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-switched"]);
      const gate = {
        // The reused worktree's upstream read, after Onicode found which branch it holds.
        matches: (args: ReadonlyArray<string>) => args.join(" ").endsWith("@{upstream}^{commit}"),
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({
        gitSpawnGate: gate,
        providerScenario: {
          pullRequest: {
            number: 91,
            title: "Switched PR worktree",
            url: "https://github.com/aislopware/sample-app/pull/91",
            baseRefName: "main",
            headRefName: "feature/pr-switched",
            state: "open",
          },
        },
      });

      const prepare = yield* Effect.forkChild(
        Effect.exit(
          preparePullRequestThread(manager, { cwd: repoDir, reference: "91", mode: "worktree" }),
        ),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(worktreePath, ["switch", "separate-work"]);
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(prepare);

      const upstreamOf = (branch: string) =>
        runGit(repoDir, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]).pipe(
          Effect.map((output) => output.stdout.trim()),
        );
      expect(yield* upstreamOf("separate-work")).toBe("origin/separate-work");
      expect(yield* upstreamOf("feature/pr-switched")).toBe("origin/feature/pr-switched");
    }),
  );

  it.effect("does not fail PR worktree prep when setup terminal startup fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-setup-failure"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "setup-failure.txt"), "setup failure\n");
      yield* runGit(repoDir, ["add", "setup-failure.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "PR setup failure branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-setup-failure"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/184/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 184,
            title: "Setup failure PR",
            url: "https://github.com/aislopware/sample-app/pull/184",
            baseRefName: "main",
            headRefName: "feature/pr-setup-failure",
            state: "open",
          },
        },
        setupScriptRunner: {
          runForThread: (input) =>
            Effect.fail(
              new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
                threadId: input.threadId,
                worktreePath: input.worktreePath,
                operation: "openTerminal",
                cause: new Error("terminal start failed"),
              }),
            ),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "184",
        mode: "worktree",
        threadId: asThreadId("thread-pr-setup-failure"),
      });

      expect(result.branch).toBe("feature/pr-setup-failure");
      expect(result.worktreePath).not.toBeNull();
      expect(NodeFS.existsSync(result.worktreePath as string)).toBe(true);
    }),
  );

  it.effect.each([
    "the repository root",
    "a project in a subdirectory",
    "a project folder only the default branch tracks",
  ])(
    "rejects worktree prep from %s when the PR head branch is checked out in the main repo",
    (from) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const cwd =
          from === "the repository root" ? repoDir : NodePath.join(repoDir, "packages", "app");
        NodeFS.mkdirSync(cwd, { recursive: true });
        const addPackage = Effect.gen(function* () {
          NodeFS.writeFileSync(NodePath.join(cwd, "package.json"), "{}\n");
          yield* runGit(repoDir, ["add", "packages"]);
          yield* runGit(repoDir, ["commit", "-m", "Add package"]);
        });
        if (from === "a project folder only the default branch tracks") yield* addPackage;
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-root-only"]);
        if (from === "a project in a subdirectory") yield* addPackage;
        if (from === "a project folder only the default branch tracks") {
          // The PR's head may track it too; only the host knows, so the default branch decides.
          yield* runGit(repoDir, ["rm", "-r", "--cached", "--quiet", "packages"]);
          yield* runGit(repoDir, ["commit", "-m", "Drop package"]);
        }

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 79,
              title: "Root-only PR",
              url: "https://github.com/aislopware/sample-app/pull/79",
              baseRefName: "main",
              headRefName: "feature/pr-root-only",
              state: "open",
            },
          },
        });

        const errorMessage = yield* preparePullRequestThread(manager, {
          cwd,
          reference: "79",
          mode: "worktree",
        }).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );

        expect(errorMessage).toContain("already checked out in the main repo");
      }),
  );

  it.effect("create_pr preserves dirty work on an already pushed branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-only-follow-up"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "pr-only.txt"), "pr only\n");
      yield* runGit(repoDir, ["add", "pr-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "PR only branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-only-follow-up"]);
      const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "staged readme\n");
      yield* runGit(repoDir, ["add", "README.md"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "pr-only.txt"), "unstaged feature work\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "untracked work\n");
      const statusBefore = (yield* runGit(repoDir, ["status", "--porcelain"])).stdout;
      const stagedBefore = (yield* runGit(repoDir, ["diff", "--cached"])).stdout;
      let generatedContent: TextGeneration.PrContentGenerationInput | undefined;

      const { manager } = yield* makeManager({
        textGeneration: {
          generatePrContent: (input) => {
            generatedContent = input;
            return Effect.succeed({ title: "PR only branch", body: "Committed feature work" });
          },
        },
        providerScenario: {
          prListSequence: [
            [],
            [
              {
                number: 201,
                title: "PR only branch",
                url: "https://github.com/aislopware/sample-app/pull/201",
                baseRefName: "main",
                headRefName: "feature/pr-only-follow-up",
                state: "open",
                isCrossRepository: false,
              },
            ],
          ],
        },
      });
      const events: GitActionProgressEvent[] = [];

      const result = yield* runStackedAction(
        manager,
        {
          cwd: repoDir,
          action: "create_pr",
        },
        {
          actionId: "action-pr-only",
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      );

      expect(result.commit.status).toBe("skipped_not_requested");
      expect(result.push.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("created");
      expect(generatedContent?.diffPatch).toContain("+pr only");
      expect(generatedContent?.diffPatch).not.toContain("staged readme");
      expect(generatedContent?.diffPatch).not.toContain("unstaged feature work");
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
      expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout).toBe(statusBefore);
      expect((yield* runGit(repoDir, ["diff", "--cached"])).stdout).toBe(stagedBefore);
      expect(
        events.filter(
          (event): event is Extract<GitActionProgressEvent, { kind: "phase_started" }> =>
            event.kind === "phase_started",
        ),
      ).toEqual([
        expect.objectContaining({
          kind: "phase_started",
          phase: "pr",
          label: "Preparing PR...",
        }),
        expect.objectContaining({
          kind: "phase_started",
          phase: "pr",
          label: "Generating PR content...",
        }),
        expect.objectContaining({
          kind: "phase_started",
          phase: "pr",
          label: "Creating pull request...",
        }),
      ]);
    }),
  );
});
