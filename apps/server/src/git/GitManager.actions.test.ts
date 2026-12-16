// oxlint-disable effecttsgo/node-builtin-import -- builds real git repositories on disk with synchronous writes and git child processes
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { expect } from "vite-plus/test";
import type { GitActionProgressEvent, ModelSelection, ServerProvider } from "@onicode/contracts";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  GitCommandError,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  SourceControlProviderError as SourceControlProviderFailure,
  TextGenerationError,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  fromRunner,
  decodeJsonReply,
} from "@onicode/provider-core/server/textGenerationOperations";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as SharedCheckoutGuard from "./sharedCheckoutGuard.ts";
import {
  withGitCheckoutLease,
  withWorkspaceLease,
  withTurnStartLease,
} from "../workspace/workspaceLease.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as NetworkLinks from "../workspace/networkLinks.ts";
import * as GitManager from "./GitManager.ts";
import {
  listed,
  listedSelectors,
  created,
  makeTempDir,
  runGit,
  initRepo,
  createBareRemote,
  configureRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  createFakeSourceControlProvider,
  runStackedAction,
  makeManager,
  layerGitManagerTest,
} from "./GitManager.testkit.ts";

it.layer(layerGitManagerTest)("GitManager - actions", (it) => {
  it.effect("status detects cross-repo PRs from the upstream remote URL owner", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      // Origin is the base repository; a lone remote would be the base itself.
      yield* runGit(repoDir, [
        "remote",
        "add",
        "origin",
        "git@github.com:aislopware/sample-app.git",
      ]);
      yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork-pr.txt"), "fork pr\n");
      yield* runGit(repoDir, ["add", "fork-pr.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Fork PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
      yield* runGit(repoDir, ["checkout", "-b", "onicode/pr-488/statemachine"]);
      yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork-seed",
        "git@github.com:jasonLaster/sample-app.git",
        forkDir,
      );

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 488,
                title: "Rebase this PR on latest main",
                url: "https://github.com/aislopware/sample-app/pull/488",
                baseRefName: "main",
                headRefName: "statemachine",
                state: "open",
                updatedAt: "2026-03-10T07:00:00Z",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "jasonLaster/sample-app",
                headRepositoryOwnerLogin: "jasonLaster",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("onicode/pr-488/statemachine");
      expect(status.pr).toEqual({
        number: 488,
        title: "Rebase this PR on latest main",
        url: "https://github.com/aislopware/sample-app/pull/488",
        baseRef: "main",
        headRef: "statemachine",
        state: "open",
        updatedAt: "2026-03-10T07:00:00.000Z",
      });
      expect(providerCalls).toContainEqual({
        operation: "listChangeRequests",
        headSelector: "statemachine",
        state: "all",
        limit: 100,
      });
    }),
  );

  it.effect("status preserves a fork PR whose head is named after the default branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["push", "fork-seed", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "onicode/pr-777/main"]);
      yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/main"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork-seed",
        "git@github.com:contributor/sample-app.git",
        forkDir,
      );

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            "contributor:main": [
              {
                number: 777,
                title: "Fork PR from main",
                url: "https://github.com/aislopware/sample-app/pull/777",
                baseRefName: "main",
                headRefName: "main",
                state: "open",
                updatedAt: "2026-03-10T07:00:00Z",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "contributor/sample-app",
                headRepositoryOwnerLogin: "contributor",
              },
            ],
          },
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("onicode/pr-777/main");
      expect(status.pr).toEqual({
        number: 777,
        title: "Fork PR from main",
        url: "https://github.com/aislopware/sample-app/pull/777",
        baseRef: "main",
        headRef: "main",
        state: "open",
        updatedAt: "2026-03-10T07:00:00.000Z",
      });
      expect(providerCalls).toContainEqual({
        operation: "listChangeRequests",
        headSelector: "contributor:main",
        state: "all",
        limit: 100,
      });
    }),
  );

  it.effect(
    "status ignores synthetic local branch aliases when the upstream remote name contains slashes",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const upstreamDir = yield* createBareRemote();
        yield* configureRemote(repoDir, "origin", originDir, "origin");
        yield* configureRemote(repoDir, "my-org/upstream", upstreamDir, "my-org/upstream");

        yield* runGit(repoDir, ["checkout", "-b", "effect-atom"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "effect-atom"]);
        yield* runGit(repoDir, ["push", "-u", "my-org/upstream", "effect-atom"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:aislopware/sample-app.git",
          originDir,
        );
        yield* runGit(repoDir, ["config", "remote.origin.pushurl", originDir]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "my-org/upstream",
          "ssh://git@github.com/aislopware/sample-app.git",
          upstreamDir,
        );
        yield* runGit(repoDir, ["config", "remote.my-org/upstream.pushurl", upstreamDir]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "effect-atom"]);
        yield* runGit(repoDir, ["checkout", "--track", "my-org/upstream/effect-atom"]);

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListByHeadSelector: {
              "effect-atom": [
                {
                  number: 1618,
                  title: "Correct PR",
                  url: "https://github.com/aislopware/onicode/pull/1618",
                  baseRefName: "main",
                  headRefName: "effect-atom",
                  state: "open",
                  updatedAt: "2026-03-01T10:00:00Z",
                },
              ],
              "upstream/effect-atom": [
                {
                  number: 1518,
                  title: "Wrong PR",
                  url: "https://github.com/aislopware/onicode/pull/1518",
                  baseRefName: "main",
                  headRefName: "upstream/effect-atom",
                  state: "open",
                  updatedAt: "2026-04-01T10:00:00Z",
                },
              ],
            },
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.refName).toBe("upstream/effect-atom");
        expect(status.pr).toEqual({
          number: 1618,
          title: "Correct PR",
          url: "https://github.com/aislopware/onicode/pull/1618",
          baseRef: "main",
          headRef: "effect-atom",
          state: "open",
          updatedAt: "2026-03-01T10:00:00.000Z",
        });
        expect(listedSelectors(providerCalls).includes("upstream/effect-atom")).toBe(false);
        expect(listedSelectors(providerCalls).includes("aislopware:upstream/effect-atom")).toBe(
          false,
        );
        expect(
          listedSelectors(providerCalls).includes("my-org/upstream:upstream/effect-atom"),
        ).toBe(false);
      }),
  );

  it.effect("status hides merged PRs on the default branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 23,
                title: "Merged PR",
                url: "https://github.com/aislopware/sample-app/pull/23",
                baseRefName: "feature/status-default-branch-target",
                headRefName: "main",
                state: "merged",
                mergedAt: "2026-01-30T10:00:00Z",
                updatedAt: "2026-01-30T10:00:00Z",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("main");
      expect(status.pr).toBeNull();
    }),
  );

  it.effect("status does not inherit a merged PR from a feature branch's default upstream", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/from-main", "origin/main"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 54,
                title: "Reverse merge from main",
                url: "https://github.com/aislopware/sample-app/pull/54",
                baseRefName: "je-filter-list",
                headRefName: "main",
                state: "merged",
                mergedAt: "2023-09-28T03:21:10Z",
                updatedAt: "2023-09-28T03:21:10Z",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/from-main");
      expect(status.pr).toBeNull();
      expect(listed(providerCalls).length > 0).toBe(false);
    }),
  );

  it.effect("branch PR lookup in a fork checkout follows the branch's own published ref", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", forkDir]);
      yield* runGit(repoDir, [
        "remote",
        "add",
        "upstream",
        "git@github.com:aislopware/sample-app.git",
      ]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      // What a new worktree thread gets: its start point as upstream, nothing published.
      yield* runGit(repoDir, ["branch", "--track", "onicode/new-thread", "origin/main"]);
      yield* runGit(repoDir, ["branch", "--track", "feature/published", "origin/main"]);
      yield* runGit(repoDir, ["branch", "--track", "onicode/pr-300/main", "origin/main"]);
      yield* runGit(repoDir, ["branch", "--track", "feature/fork-merged", "origin/main"]);
      yield* runGit(repoDir, ["branch", "--track", "feature/fork-open", "origin/main"]);
      yield* runGit(repoDir, [
        "push",
        "origin",
        "feature/published",
        "feature/fork-merged",
        "feature/fork-open",
      ]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:contributor/sample-app.git",
        forkDir,
      );

      const forkPullRequest = {
        baseRefName: "main",
        isCrossRepository: true,
        headRepositoryNameWithOwner: "contributor/sample-app",
        headRepositoryOwnerLogin: "contributor",
      } as const;
      const { service, calls } = createFakeSourceControlProvider({
        prListByRepository: {
          "contributor/sample-app": [
            {
              number: 12,
              title: "Merged inside the fork",
              url: "https://github.com/contributor/sample-app/pull/12",
              baseRefName: "main",
              headRefName: "feature/fork-merged",
              state: "merged",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "contributor/sample-app",
              headRepositoryOwnerLogin: "contributor",
            },
            {
              number: 13,
              title: "Open inside the fork",
              url: "https://github.com/contributor/sample-app/pull/13",
              baseRefName: "main",
              headRefName: "feature/fork-open",
              state: "open",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "contributor/sample-app",
              headRepositoryOwnerLogin: "contributor",
            },
          ],
        },
        prListByHeadSelector: {
          "contributor:main": [
            {
              ...forkPullRequest,
              number: 300,
              title: "Fork main",
              url: "https://github.com/aislopware/sample-app/pull/300",
              headRefName: "main",
              state: "merged",
            },
          ],
          "feature/published": [
            {
              ...forkPullRequest,
              number: 224,
              title: "Fork feature",
              url: "https://github.com/aislopware/sample-app/pull/224",
              headRefName: "feature/published",
              state: "open",
            },
          ],
        },
      });
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...service,
          createsChangeRequestsIn: ({ repository }) =>
            Effect.succeed(repository === "aislopware/sample-app"),
        },
      });

      const unpublished = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "onicode/new-thread",
      });
      expect(unpublished).toBeNull();
      expect(listedSelectors(calls)).toEqual([]);

      const published = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/published",
      });
      expect(published?.number).toBe(224);

      const pullRequestWorktree = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "onicode/pr-300/main",
      });
      expect(pullRequestWorktree?.number).toBe(300);

      // Status keeps searching upstream only, so Create PR there stays available.
      expect(
        yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/fork-merged" }),
      ).toBeNull();
      // Cleanup also accepts a pull request merged inside the fork.
      const mergedInFork = yield* manager.branchPullRequest(
        { cwd: repoDir, branch: "feature/fork-merged" },
        { refresh: true, includeHeadRepository: true },
      );
      expect(mergedInFork).toMatchObject({
        number: 12,
        state: "merged",
        repositoryKey: "github.com/contributor/sample-app",
      });
      expect(
        yield* manager.branchPullRequest(
          { cwd: repoDir, branch: "feature/fork-open" },
          { refresh: true, includeHeadRepository: true },
        ),
      ).toBeNull();
    }),
  );

  it.effect("branch PR lookup ignores the PR of a local branch the branch tracks", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "develop"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
      // `--track` from a local branch, or `branch.autoSetupMerge=always`, records remote ".".
      yield* runGit(repoDir, ["checkout", "-b", "feature/local-base", "--track", "develop"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            develop: [
              {
                number: 61,
                title: "Release develop",
                url: "https://github.com/aislopware/sample-app/pull/61",
                baseRefName: "main",
                headRefName: "develop",
                state: "open",
                updatedAt: "2026-05-01T10:00:00Z",
              },
            ],
            // Someone else's branch of the same name; this one was never pushed.
            "feature/local-base": [
              {
                number: 62,
                title: "Another local base",
                url: "https://github.com/aislopware/sample-app/pull/62",
                baseRefName: "main",
                headRefName: "feature/local-base",
                state: "open",
                updatedAt: "2026-05-01T10:00:00Z",
              },
            ],
          },
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/local-base");
      expect(status.pr).toBeNull();
      expect(listedSelectors(providerCalls).includes("develop")).toBe(false);

      const branchPullRequest = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/local-base",
      });
      expect(branchPullRequest).toBeNull();
    }),
  );

  it.effect("finds a fork PR when the branch tracks another local branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      const branch = "feature/local-track";
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", branch, "--track", "main"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Fork feature"]);
      yield* runGit(repoDir, ["push", "fork", branch]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:owner/repo.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:alice/repo.git",
        forkDir,
      );

      const { manager } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            [branch]: [
              {
                number: 42,
                title: "Fork feature",
                url: "https://github.com/owner/repo/pull/42",
                baseRefName: "main",
                headRefName: branch,
                state: "open",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "alice/repo",
                headRepositoryOwnerLogin: "alice",
              },
            ],
          },
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      const remoteStatus = yield* manager.remoteStatus({ cwd: repoDir });
      const branchPullRequest = yield* manager.branchPullRequest({ cwd: repoDir, branch });
      expect({
        status: status.pr?.number ?? null,
        remoteStatus: remoteStatus?.pr?.number ?? null,
        branchPullRequest: branchPullRequest?.number ?? null,
      }).toEqual({ status: 42, remoteStatus: 42, branchPullRequest: 42 });
    }),
  );

  it.effect(
    "status does not inherit a release PR from a worktree's non-default base upstream",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["push", "origin", "main:dev"]);
        yield* runGit(repoDir, ["fetch", "origin"]);
        yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/from-dev", "origin/dev"]);
        yield* runGit(repoDir, ["config", "branch.feature/from-dev.oni-merge-base", "dev"]);

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListByHeadSelector: {
              dev: [
                {
                  number: 49,
                  title: "Release dev to main",
                  url: "https://github.com/aislopware/sample-app/pull/49",
                  baseRefName: "main",
                  headRefName: "dev",
                  state: "merged",
                  updatedAt: "2026-08-20T10:00:00Z",
                },
              ],
            },
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.refName).toBe("feature/from-dev");
        expect(status.pr).toBeNull();
        expect(listedSelectors(providerCalls).includes("dev")).toBe(false);
      }),
  );

  it.effect("status finds a PR pushed under the branch's own name despite a default upstream", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pushed-plain", "origin/main"]);
      yield* runGit(repoDir, ["push", "origin", "feature/pushed-plain"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            "feature/pushed-plain": [
              {
                number: 88,
                title: "Pushed without -u",
                url: "https://github.com/aislopware/sample-app/pull/88",
                baseRefName: "main",
                headRefName: "feature/pushed-plain",
                state: "open",
                updatedAt: "2026-05-01T10:00:00Z",
              },
            ],
          },
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/pushed-plain");
      expect(status.pr?.number).toBe(88);
      expect(listedSelectors(providerCalls).includes("main")).toBe(false);
    }),
  );

  it.effect(
    "status finds a fork PR pushed under the branch's own name despite a default upstream",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
        yield* configureRemote(repoDir, "team/fork", forkDir, "team/fork");
        yield* runGit(repoDir, ["checkout", "-b", "feature/fork-plain", "origin/main"]);
        yield* runGit(repoDir, ["push", "team/fork", "feature/fork-plain"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:aislopware/sample-app.git",
          originDir,
        );
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "team/fork",
          "git@github.com:contributor/sample-app.git",
          forkDir,
        );

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListByHeadSelector: {
              "feature/fork-plain": [
                {
                  number: 89,
                  title: "Fork PR pushed without -u",
                  url: "https://github.com/aislopware/sample-app/pull/89",
                  baseRefName: "main",
                  headRefName: "feature/fork-plain",
                  state: "open",
                  updatedAt: "2026-05-01T10:00:00Z",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "contributor/sample-app",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
            },
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.pr?.number).toBe(89);
        expect(listedSelectors(providerCalls).includes("feature/fork-plain")).toBe(true);
        expect(
          listedSelectors(providerCalls).some((selector) => selector.startsWith("contributor:")),
        ).toBe(false);
        expect(listedSelectors(providerCalls).includes("main")).toBe(false);
      }),
  );

  it.effect("status prefers open PR when merged PR has newer updatedAt", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-open-over-merged"]);
      yield* runGit(repoDir, [
        "remote",
        "add",
        "origin",
        "https://github.com/aislopware/sample-app.git",
      ]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 45,
                title: "Merged PR",
                url: "https://github.com/aislopware/sample-app/pull/45",
                baseRefName: "main",
                headRefName: "feature/status-open-over-merged",
                state: "merged",
                mergedAt: "2026-01-31T10:00:00Z",
                updatedAt: "2026-02-01T10:00:00Z",
              },
              {
                number: 46,
                title: "Open PR",
                url: "https://github.com/aislopware/sample-app/pull/46",
                baseRefName: "main",
                headRefName: "feature/status-open-over-merged",
                state: "open",
                updatedAt: "2026-01-30T10:00:00Z",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/status-open-over-merged");
      expect(status.pr).toEqual({
        number: 46,
        title: "Open PR",
        url: "https://github.com/aislopware/sample-app/pull/46",
        baseRef: "main",
        headRef: "feature/status-open-over-merged",
        state: "open",
        updatedAt: "2026-01-30T10:00:00.000Z",
      });
    }),
  );

  it.effect("status keeps the last known PR when a later lookup fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-sticky"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-sticky"]);

      const existingPr = {
        number: 214,
        title: "Sticky PR",
        url: "https://github.com/aislopware/sample-app/pull/214",
        baseRefName: "main",
        headRefName: "feature/pr-sticky",
      };
      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [[existingPr]],
          failWith: "The host is signed out.",
          failAfterCalls: 1,
        },
      });

      const first = yield* manager.status({ cwd: repoDir });
      expect(first.pr?.number).toBe(214);

      yield* manager.invalidateStatus(repoDir);
      const second = yield* manager.status({ cwd: repoDir });
      expect(second.pr?.number).toBe(214);
    }),
  );

  it.effect(
    "status does not reuse a stale PR after the branch is retargeted to a different upstream",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-retarget"]);

        const originRemote = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originRemote]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-retarget"]);

        const existingPr = {
          number: 214,
          title: "Sticky PR",
          url: "https://github.com/aislopware/sample-app/pull/214",
          baseRefName: "main",
          headRefName: "feature/pr-retarget",
        };
        const { manager } = yield* makeManager({
          providerScenario: {
            prListSequence: [[existingPr]],
            failWith: "The host is signed out.",
            failAfterCalls: 1,
          },
        });

        const first = yield* manager.status({ cwd: repoDir });
        expect(first.pr?.number).toBe(214);

        const forkRemote = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork", forkRemote]);
        yield* runGit(repoDir, ["push", "fork", "feature/pr-retarget"]);
        yield* runGit(repoDir, [
          "branch",
          "--set-upstream-to=fork/feature/pr-retarget",
          "feature/pr-retarget",
        ]);

        yield* manager.invalidateStatus(repoDir);
        const second = yield* manager.status({ cwd: repoDir });
        expect(second.pr).toBeNull();
      }),
  );

  it.effect("creates a commit when working tree is dirty", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nworld\n");
      let generatedPolicy: TextGeneration.CommitMessageGenerationInput["policy"] = undefined;

      const { manager } = yield* makeManager({
        serverSettings: {
          sourceControlWritingStyle: {
            mode: "custom" as const,
            customInstructions: "Use a direct tone.",
          },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            generatedPolicy = input.policy;
            return Effect.succeed({ subject: "Implement stacked git actions", body: "" });
          },
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.commit.status).toBe("created");
      expect(result.push.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("skipped_not_requested");
      expect(generatedPolicy).toMatchObject({ commitInstructions: "Use a direct tone." });
      expect(result.toast).toMatchObject({
        description: "Implement stacked git actions",
        cta: {
          kind: "run_action",
          label: "Push",
          action: {
            kind: "push",
          },
        },
      });
      expect(result.toast.title).toMatch(/^Committed [0-9a-f]{7}$/);
      expect(
        yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toBe("Implement stacked git actions");
    }),
  );

  it.effect("shows hook output lines without terminal colour codes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["config", "core.hooksPath", ".git/hooks"]);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".git/hooks"), { recursive: true });
      const hookPath = NodePath.join(repoDir, ".git/hooks/pre-commit");
      NodeFS.writeFileSync(hookPath, "#!/bin/sh\nprintf '\\033[32mLint passed\\033[0m\\n'\n");
      NodeFS.chmodSync(hookPath, 0o755);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hooked\n");
      const { manager } = yield* makeManager();
      const events: GitActionProgressEvent[] = [];

      yield* runStackedAction(
        manager,
        { cwd: repoDir, action: "commit", commitMessage: "Typed subject" },
        {
          actionId: "action-hook-colour",
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      );

      expect(
        events.flatMap((event) => (event.kind === "hook_output" ? [event.text] : [])),
      ).toContain("Lint passed");
    }),
  );

  it.effect("keeps the indentation of a typed commit body's first line", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "indented\n");
      const { manager } = yield* makeManager();

      yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: "Fix the parser\n\n    parse(input)\n    render(output)",
      });

      expect((yield* runGit(repoDir, ["log", "-1", "--pretty=%B"])).stdout.trimEnd()).toBe(
        "Fix the parser\n\n    parse(input)\n    render(output)",
      );
    }),
  );

  it.effect("stages the worktree once for a typed commit message", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "typed\n");
      const gitCommands: string[] = [];
      const { manager } = yield* makeManager({ gitCommands });

      const created = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: "Typed subject\n\nTyped body",
      });

      expect(created.commit).toMatchObject({ status: "created", subject: "Typed subject" });
      expect(gitCommands.filter((args) => args.endsWith("add -A"))).toHaveLength(1);
      expect((yield* runGit(repoDir, ["log", "-1", "--pretty=%B"])).stdout.trim()).toBe(
        "Typed subject\n\nTyped body",
      );

      // Status shows the staged change, but staging the reverted worktree leaves nothing.
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "staged\n");
      yield* runGit(repoDir, ["add", "README.md"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "typed\n");
      const head = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;

      const skipped = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: "Nothing to commit",
      });

      expect(skipped.commit.status).toBe("skipped_no_changes");
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(head);
      expect((yield* runGit(repoDir, ["show", ":README.md"])).stdout).toBe("staged\n");

      // A selected file whose edit was reverted resets the index first, so a staged gitlink must
      // count even when diffs hide it.
      yield* runGit(repoDir, ["reset", "--quiet"]);
      yield* runGit(repoDir, ["config", "diff.ignoreSubmodules", "all"]);
      yield* runGit(repoDir, ["update-index", "--add", "--cacheinfo", `160000,${head.trim()},sub`]);
      const selected = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: "Nothing selected to commit",
        filePaths: ["README.md"],
      });
      expect(selected.commit.status).toBe("skipped_no_changes");
      expect((yield* runGit(repoDir, ["ls-files", "--stage", "sub"])).stdout).toContain("160000");
      yield* runGit(repoDir, ["config", "--unset", "diff.ignoreSubmodules"]);
      yield* runGit(repoDir, ["rm", "--cached", "--quiet", "sub"]);

      // A generated message already checked a scratch index, so staging again stays at two.
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "generated\n");
      gitCommands.length = 0;
      const generated = yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });
      expect(generated.commit.status).toBe("created");
      expect(gitCommands.filter((args) => args.endsWith("add -A"))).toHaveLength(2);
    }),
  );

  it.effect("truncates a typed commit subject and hook output without splitting a flag", () =>
    Effect.gen(function* () {
      const flag = "\uD83C\uDDEF\uD83C\uDDF5";
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".git", "hooks"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
        `#!/bin/sh\nprintf '%s\\n' '${"a".repeat(498)}${flag}bbbb'\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split flag\n");
      const { manager } = yield* makeManager();
      const events: GitActionProgressEvent[] = [];

      const split = yield* runStackedAction(
        manager,
        {
          cwd: repoDir,
          action: "commit",
          commitMessage: `${"a".repeat(67)}${flag}bbbb`,
        },
        {
          actionId: "action-flag-toast",
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      );

      expect(split.toast.description).toBe(`${"a".repeat(67)}...`);
      const hookLines = events
        .filter(
          (event): event is Extract<GitActionProgressEvent, { kind: "hook_output" }> =>
            event.kind === "hook_output",
        )
        .map((event) => event.text);
      expect(hookLines).toContain("a".repeat(498));

      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "whole flag\n");
      const intact = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: `${"a".repeat(65)}${flag}bbbb`,
      });

      expect(intact.toast.description).toBe(`${"a".repeat(65)}${flag}...`);
    }),
  );

  it.effect(
    "truncates commit subjects, toast descriptions, and hook output without splitting an emoji",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.mkdirSync(NodePath.join(repoDir, ".git", "hooks"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
          `#!/bin/sh\nprintf '%s\\n' '${"a".repeat(499)}😀bbbb'\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split emoji\n");
        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitMessage: () =>
              Effect.succeed({ subject: `${"a".repeat(71)}😀bb`, body: "" }),
          },
        });
        const events: GitActionProgressEvent[] = [];

        const split = yield* runStackedAction(
          manager,
          {
            cwd: repoDir,
            action: "commit",
            commitMessage: `${"a".repeat(68)}😀bbbb`,
          },
          {
            actionId: "action-emoji-toast",
            progressReporter: {
              publish: (event) =>
                Effect.sync(() => {
                  events.push(event);
                }),
            },
          },
        );

        expect(split.toast.description).toBe(`${"a".repeat(68)}...`);
        const hookLines = events
          .filter(
            (event): event is Extract<GitActionProgressEvent, { kind: "hook_output" }> =>
              event.kind === "hook_output",
          )
          .map((event) => event.text);
        expect(hookLines).toContain("a".repeat(499));

        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "whole emoji\n");
        const intact = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          commitMessage: `${"a".repeat(67)}😀bbbb`,
        });

        expect(intact.toast.description).toBe(`${"a".repeat(67)}😀...`);

        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "generated emoji\n");
        const generated = yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

        expect(generated.commit.subject).toBe("a".repeat(71));
        expect(generated.toast.description).toBe("a".repeat(71));
      }),
  );

  it.effect(
    "truncates toast descriptions and hook output without cutting a combining mark off its letter",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.mkdirSync(NodePath.join(repoDir, ".git", "hooks"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
          `#!/bin/sh\nprintf '%s\\n' '${"a".repeat(499)}e\u0301bbbb'\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split mark\n");
        const { manager } = yield* makeManager();
        const events: GitActionProgressEvent[] = [];

        const result = yield* runStackedAction(
          manager,
          {
            cwd: repoDir,
            action: "commit",
            commitMessage: `${"a".repeat(68)}e\u0301bbbb`,
          },
          {
            actionId: "action-mark-toast",
            progressReporter: {
              publish: (event) =>
                Effect.sync(() => {
                  events.push(event);
                }),
            },
          },
        );

        expect(result.toast.description).toBe(`${"a".repeat(68)}...`);
        const hookLines = events
          .filter(
            (event): event is Extract<GitActionProgressEvent, { kind: "hook_output" }> =>
              event.kind === "hook_output",
          )
          .map((event) => event.text);
        expect(hookLines).toContain("a".repeat(499));

        // Myanmar KA plus vowel sign AA: Intl.Segmenter puts a boundary between them.
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split spacing mark\n");
        const spacing = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          commitMessage: `${"a".repeat(68)}\u1000\u102Bbbbb`,
        });

        expect(spacing.toast.description).toBe(`${"a".repeat(68)}...`);
      }),
  );

  it.effect(
    "truncates a typed commit subject without cutting a mark outside the BMP off its letter",
    () =>
      Effect.gen(function* () {
        // Chakma KAA plus vowel sign A: both letter and mark are two code units each.
        const syllable = "\u{11107}\u{11127}";
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "astral mark\n");
        const { manager } = yield* makeManager();

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          commitMessage: `${"a".repeat(67)}${syllable}bbbb`,
        });

        expect(result.toast.description).toBe(`${"a".repeat(67)}...`);
      }),
  );

  it.effect("truncates a typed commit subject and hook output without splitting a flag", () =>
    Effect.gen(function* () {
      const flag = "\uD83C\uDDEF\uD83C\uDDF5";
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".git", "hooks"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
        `#!/bin/sh\nprintf '%s\\n' '${"a".repeat(498)}${flag}bbbb'\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split flag\n");
      const { manager } = yield* makeManager();
      const events: GitActionProgressEvent[] = [];

      const split = yield* runStackedAction(
        manager,
        {
          cwd: repoDir,
          action: "commit",
          commitMessage: `${"a".repeat(67)}${flag}bbbb`,
        },
        {
          actionId: "action-flag-toast",
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      );

      expect(split.toast.description).toBe(`${"a".repeat(67)}...`);
      const hookLines = events
        .filter(
          (event): event is Extract<GitActionProgressEvent, { kind: "hook_output" }> =>
            event.kind === "hook_output",
        )
        .map((event) => event.text);
      expect(hookLines).toContain("a".repeat(498));

      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "whole flag\n");
      const intact = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: `${"a".repeat(65)}${flag}bbbb`,
      });

      expect(intact.toast.description).toBe(`${"a".repeat(65)}${flag}...`);
    }),
  );

  it.effect("truncates a typed commit subject without splitting a joined emoji", () =>
    Effect.gen(function* () {
      const technologist = "👩‍💻";
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split joined emoji\n");
      const { manager } = yield* makeManager();

      const split = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: `${"a".repeat(67)}${technologist}bbbb`,
      });

      expect(split.toast.description).toBe(`${"a".repeat(67)}...`);

      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "whole joined emoji\n");
      const intact = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: `${"a".repeat(64)}${technologist}bbbb`,
      });

      expect(intact.toast.description).toBe(`${"a".repeat(64)}${technologist}...`);
    }),
  );
  it.effect("lowercases a capitalized Conventional Commits description", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const subjects = [
        "ci: Run E2E on pull requests",
        "feat(web)!: A new layout",
        "fix: C++ compilation",
        "fix: App.tsx exports",
        "fix: X-Frame-Options header",
      ];
      const queued = [...subjects];

      const { manager } = yield* makeManager({
        serverSettings: { sourceControlWritingStyle: { mode: "conventional_commits" as const } },
        textGeneration: {
          generateCommitMessage: () => Effect.succeed({ subject: queued.shift() ?? "", body: "" }),
        },
      });

      const committed: Array<string> = [];
      for (const [index] of subjects.entries()) {
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), `change ${index}\n`);
        yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });
        committed.push((yield* runGit(repoDir, ["log", "-1", "--pretty=%s"])).stdout.trim());
      }

      expect(committed).toEqual([
        "ci: run E2E on pull requests",
        "feat(web)!: a new layout",
        "fix: C++ compilation",
        "fix: App.tsx exports",
        "fix: X-Frame-Options header",
      ]);
    }),
  );

  it.effect("includes CLAUDE.md for Claude writers only when it differs from AGENTS.md", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "AGENTS.md"), "Use imperative subjects.\n");
      NodeFS.copyFileSync(NodePath.join(repoDir, "AGENTS.md"), NodePath.join(repoDir, "CLAUDE.md"));
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\n");
      const commitInstructions: Array<string | undefined> = [];

      const { manager } = yield* makeManager({
        serverSettings: {
          textGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-5",
          },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            commitInstructions.push(input.policy?.commitInstructions);
            return Effect.succeed({ subject: "Update readme", body: "" });
          },
        },
      });

      yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

      NodeFS.writeFileSync(NodePath.join(repoDir, "CLAUDE.md"), "Mention the Claude provider.\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello again\n");
      yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

      expect(commitInstructions[0]).toContain("Local AGENTS.md:\nUse imperative subjects.");
      expect(commitInstructions[0]).not.toContain("Local CLAUDE.md:");
      expect(commitInstructions[1]).toContain("Local CLAUDE.md:\nMention the Claude provider.");

      // An instruction file a link carries onto a share is never resolved or read.
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello once more\n");
      yield* runStackedAction(manager, { cwd: repoDir, action: "commit" }).pipe(
        Effect.provideService(NetworkLinks.NetworkPathReachedBy, async (_path, filePath) =>
          filePath === "CLAUDE.md" ? "\\\\nas\\share\\CLAUDE.md" : null,
        ),
      );
      expect(commitInstructions[2]).toContain("Local AGENTS.md:\nUse imperative subjects.");
      expect(commitInstructions[2]).not.toContain("Local CLAUDE.md:");
    }),
  );

  it.effect("keeps signature output out of recent commit subjects", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const signingKey = NodePath.join(yield* makeTempDir("onicode-git-signing-key-"), "key");
      NodeChildProcess.execFileSync("ssh-keygen", [
        "-q",
        "-t",
        "ed25519",
        "-N",
        "",
        "-f",
        signingKey,
      ]);
      yield* runGit(repoDir, ["config", "gpg.format", "ssh"]);
      // A global signer such as 1Password's cannot use the fixture's generated key.
      yield* runGit(repoDir, ["config", "gpg.ssh.program", "ssh-keygen"]);
      yield* runGit(repoDir, ["config", "user.signingkey", `${signingKey}.pub`]);
      yield* runGit(repoDir, ["config", "log.showSignature", "true"]);
      yield* runGit(repoDir, ["commit", "--amend", "-S", "--no-edit"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello again\n");
      let commitInstructions: string | undefined;

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: (input) => {
            commitInstructions = input.policy?.commitInstructions;
            return Effect.succeed({ subject: "Update readme", body: "" });
          },
        },
      });

      yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

      expect(commitInstructions).toMatch(
        /Recent commit subjects from this repository:\nInitial commit$/,
      );
    }),
  );

  it.effect("falls back when the dedicated source control writer is unavailable", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nworld\n");
      const missingInstanceId = ProviderInstanceId.make("missing_writer");
      let generatedModelSelection:
        | TextGeneration.CommitMessageGenerationInput["modelSelection"]
        | undefined;

      const { manager } = yield* makeManager({
        serverSettings: {
          providerInstances: {
            [missingInstanceId]: {
              driver: ProviderDriverKind.make("missing-driver"),
              config: {},
            },
          },
          sourceControlWriterModelSelection: {
            instanceId: missingInstanceId,
            model: "missing-model",
          },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            generatedModelSelection = input.modelSelection;
            return Effect.succeed({ subject: "Use the available writer", body: "" });
          },
        },
      });

      yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
      });

      expect(generatedModelSelection).toEqual(DEFAULT_SERVER_SETTINGS.textGenerationModelSelection);
    }),
  );

  it.effect("uses an explicit project's provider settings for generated commit text", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nproject\n");
      const projectId = ProjectId.make("project:git-action-settings");
      const disabledInstanceId = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId;
      let generatedModelSelection:
        | TextGeneration.CommitMessageGenerationInput["modelSelection"]
        | undefined;

      const { manager } = yield* makeManager({
        serverSettings: {
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [disabledInstanceId]: { enabled: false } },
            },
          },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            generatedModelSelection = input.modelSelection;
            return Effect.succeed({ subject: "Use the project writer", body: "" });
          },
        },
      });

      yield* manager.runStackedAction({
        actionId: "test-project-action-settings",
        cwd: repoDir,
        action: "commit",
        projectId,
      });

      expect(generatedModelSelection?.instanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    }),
  );

  it.effect("prefers a V2-native thread's project settings over an explicit project", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nproject\n");
      const projectId = ProjectId.make("project:git-settings");
      const threadId = ThreadId.make("thread:git-settings");
      const projectModel: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-project-writer",
      };
      const providerInstanceId = ProviderInstanceId.make("codex");
      const createdAt = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
      let generatedModelSelection:
        | TextGeneration.CommitMessageGenerationInput["modelSelection"]
        | undefined;

      const { manager } = yield* makeManager({
        serverSettings: {
          projectSettingsOverrides: { [projectId]: { textGenerationModelSelection: projectModel } },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            generatedModelSelection = input.modelSelection;
            return Effect.succeed({ subject: "Use the project writer", body: "" });
          },
        },
        seed: Effect.gen(function* () {
          yield* (yield* ProjectStore.ProjectStoreV2).apply({
            sequence: 1,
            eventId: EventId.make("event:git-settings:project"),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: DateTime.formatIso(createdAt),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: "Git settings",
              workspaceRoot: "/elsewhere",
              defaultModelSelection: null,
              scripts: [],
              createdAt: DateTime.formatIso(createdAt),
              updatedAt: DateTime.formatIso(createdAt),
            },
          });
          yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
            id: EventId.make("event:git-settings:thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: createdAt,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: "Git settings",
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: repoDir,
              activeProviderThreadId: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt,
              updatedAt: createdAt,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
        }),
      });

      yield* manager.runStackedAction({
        actionId: "test-action-id",
        cwd: repoDir,
        action: "commit",
        threadId,
        projectId: ProjectId.make("project:other"),
      });

      expect(generatedModelSelection).toEqual(projectModel);
    }),
  );

  it.effect.each([undefined, ["README.md"]])(
    "a failed generation preserves staging changed while generating (paths: %s)",
    (filePaths) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nstaged\n");
        yield* runGit(repoDir, ["add", "README.md"]);
        NodeFS.appendFileSync(NodePath.join(repoDir, "README.md"), "unstaged\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "untracked\n");
        const indexBefore = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
        const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
        const gitDriver = yield* GitVcsDriver.GitVcsDriver;
        let indexDuring: Buffer | undefined;
        let indexAfterUserStage: Buffer | undefined;
        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitMessage: () =>
              Effect.gen(function* () {
                indexDuring = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
                yield* runGit(repoDir, ["add", "untracked.txt"]).pipe(
                  Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
                  Effect.orDie,
                );
                indexAfterUserStage = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
                return yield* new TextGenerationError({
                  operation: "generateCommitMessage",
                  detail: "Provider rejected generation",
                });
              }),
          },
        });
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          ...(filePaths ? { filePaths } : {}),
        }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(indexDuring).toEqual(indexBefore);
        expect(NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"))).toEqual(
          indexAfterUserStage,
        );
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
        expect((yield* runGit(repoDir, ["diff"])).stdout).toContain("+unstaged");
      }),
  );

  it.effect.each([{ indexLockedAfterCommit: false }, { indexLockedAfterCommit: true }])(
    "commits only selected files when filePaths is provided (index locked after commit: $indexLockedAfterCommit)",
    ({ indexLockedAfterCommit }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const lockPath = NodePath.join(repoDir, ".git/index.lock");
        if (indexLockedAfterCommit) {
          yield* runGit(repoDir, ["config", "core.hooksPath", ".git/hooks"]);
          NodeFS.mkdirSync(NodePath.join(repoDir, ".git/hooks"), { recursive: true });
          const hookPath = NodePath.join(repoDir, ".git/hooks/post-commit");
          NodeFS.writeFileSync(
            hookPath,
            '#!/bin/sh\n: > "$(git rev-parse --absolute-git-dir)/index.lock"\n',
          );
          NodeFS.chmodSync(hookPath, 0o755);
        }
        NodeFS.writeFileSync(NodePath.join(repoDir, "a.txt"), "file a\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, "b.txt"), "file b\n");

        const { manager } = yield* makeManager();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          filePaths: ["a.txt"],
        });

        expect(result.commit.status).toBe("created");
        expect(result.commit).not.toHaveProperty("indexSyncFailed");
        expect(NodeFS.existsSync(lockPath)).toBe(indexLockedAfterCommit);
        if (indexLockedAfterCommit) {
          expect(result.toast.description).toBe(
            "Git could not update its index after the commit. Check git status before your next commit.",
          );
          NodeFS.rmSync(lockPath);
        } else {
          expect(result.toast.description).toBe(result.commit.subject);
        }

        const statusStdout = yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
          Effect.map((r) => r.stdout),
        );
        expect(statusStdout).toContain("b.txt");
        expect(statusStdout).not.toContain("a.txt");
      }),
  );

  it.effect("creates feature branch, commits, and pushes with featureBranch option", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nfeature-branch\n");
      let generatedCount = 0;

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: (input) =>
            Effect.sync(() => {
              generatedCount += 1;
              return {
                subject: "Implement stacked git actions",
                body: "",
                ...(input.includeBranch ? { branch: "feature/implement-stacked-git-actions" } : {}),
              };
            }),
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
        featureBranch: true,
      });

      expect(result.branch.status).toBe("created");
      expect(result.branch.name).toBe("feature/implement-stacked-git-actions");
      expect(result.commit.status).toBe("created");
      expect(result.push.status).toBe("pushed");
      expect(result.toast).toMatchObject({
        description: "Implement stacked git actions",
        cta: {
          kind: "run_action",
          label: "Create PR",
          action: {
            kind: "create_pr",
          },
        },
      });
      expect(result.toast.title).toMatch(
        /^Pushed [0-9a-f]{7} to origin\/feature\/implement-stacked-git-actions$/,
      );
      expect(
        yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toBe("feature/implement-stacked-git-actions");

      const mainSha = yield* runGit(repoDir, ["rev-parse", "main"]).pipe(
        Effect.map((r) => r.stdout.trim()),
      );
      const mergeBase = yield* runGit(repoDir, ["merge-base", "main", "HEAD"]).pipe(
        Effect.map((r) => r.stdout.trim()),
      );
      expect(mergeBase).toBe(mainSha);
      expect(generatedCount).toBe(1);
    }),
  );

  it.effect.each([{ indexLocked: false }, { indexLocked: true }])(
    "reports the branch after a failing post-checkout hook switches HEAD (index locked: $indexLocked)",
    ({ indexLocked }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(cwd);
        yield* runGit(cwd, ["config", "core.hooksPath", ".git/hooks"]);
        NodeFS.mkdirSync(NodePath.join(cwd, ".git", "hooks"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(cwd, ".git", "hooks", "post-checkout"),
          `#!/bin/sh\n${indexLocked ? ": > .git/index.lock\n" : ""}exit 1\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
        const { manager } = yield* makeManager();
        const events: GitActionProgressEvent[] = [];
        const error = yield* runStackedAction(
          manager,
          { cwd, action: "commit", featureBranch: true, commitMessage: "Retry checkout" },
          {
            progressReporter: {
              publish: (event) =>
                Effect.sync(() => {
                  events.push(event);
                }),
            },
          },
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(GitCommandError);
        expect(NodeFS.existsSync(NodePath.join(cwd, ".git", "index.lock"))).toBe(indexLocked);
        expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(
          "feature/retry-checkout",
        );
        expect(events.at(-1)).toMatchObject({
          kind: "action_failed",
          phase: "branch",
          createdBranch: "feature/retry-checkout",
        });
      }),
  );

  it.effect.each([
    {
      name: "a branch switch",
      start: ["switch", "main"],
      moveTo: ["switch", "terminal-work"],
      from: "main",
    },
    {
      name: "a detached commit switch",
      start: ["switch", "--detach", "main"],
      moveTo: ["switch", "--detach", "terminal-work"],
      from: "The starting commit",
    },
  ])("does not create a feature branch after $name moves the checkout", (scenario) =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(cwd);
      yield* runGit(cwd, ["switch", "-c", "terminal-work"]);
      yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Unrelated branch commit"]);
      yield* runGit(cwd, scenario.start);
      NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
      const { manager } = yield* makeManager();

      const error = yield* runStackedAction(
        manager,
        { cwd, action: "commit", featureBranch: true, commitMessage: "Add local notes" },
        {
          guardCheckoutMove: (_checkout, effect) =>
            Effect.sync(() => {
              NodeChildProcess.execFileSync("git", scenario.moveTo, { cwd, stdio: "ignore" });
            }).pipe(Effect.andThen(effect)),
        },
      ).pipe(Effect.flip);

      expect(error.message).toContain(`${scenario.from} is no longer checked out at ${cwd}`);
      expect((yield* runGit(cwd, ["branch", "--list", "feature/*"])).stdout.trim()).toBe("");
      expect((yield* runGit(cwd, ["status", "--porcelain"])).stdout).toContain("README.md");
    }),
  );

  it.effect("starts a feature branch from the starting branch after a later checkout switch", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(cwd);
      const mainSha = (yield* runGit(cwd, ["rev-parse", "main"])).stdout.trim();
      yield* runGit(cwd, ["switch", "-c", "terminal-work"]);
      yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Unrelated branch commit"]);
      yield* runGit(cwd, ["switch", "main"]);
      NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
      let checkingOut = false;
      const gate = {
        matches: (args: ReadonlyArray<string>) =>
          checkingOut && args.join(" ") === "symbolic-ref --quiet HEAD",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({ gitSpawnGate: gate });

      const action = yield* Effect.forkChild(
        runStackedAction(
          manager,
          { cwd, action: "commit", featureBranch: true, commitMessage: "Add local notes" },
          {
            guardCheckoutMove: (_checkout, effect) =>
              Effect.sync(() => {
                checkingOut = true;
              }).pipe(Effect.andThen(effect)),
          },
        ),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(cwd, ["switch", "terminal-work"]);
      yield* Deferred.succeed(gate.release, undefined);
      const result = yield* Fiber.join(action);

      expect(result.branch).toEqual({ status: "created", name: "feature/add-local-notes" });
      expect((yield* runGit(cwd, ["rev-parse", "HEAD^"])).stdout.trim()).toBe(mainSha);
    }),
  );

  it.effect.each([
    { branch: "fix/name", existingBranches: ["fix"], expected: "fix-2/name" },
    { branch: "fix/name", existingBranches: ["fix/name/child"], expected: "fix/name-2" },
  ])("commits on $expected when $branch has ref namespace collisions", (scenario) =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const mainSha = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
      for (const branch of scenario.existingBranches) {
        yield* runGit(repoDir, ["branch", branch]);
      }
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nnamespace-collision\n");

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: () =>
            Effect.succeed({
              subject: "Fix namespace collision",
              body: "",
              branch: scenario.branch,
            }),
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        featureBranch: true,
      });

      expect(result.branch).toEqual({ status: "created", name: scenario.expected });
      expect(result.commit.status).toBe("created");
      expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe(
        scenario.expected,
      );
      expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
      for (const branch of ["main", ...scenario.existingBranches]) {
        expect((yield* runGit(repoDir, ["rev-parse", branch])).stdout.trim()).toBe(mainSha);
      }
    }),
  );

  it.effect("makes no feature branch when the checkout move is refused", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nrefused\n");
      const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: () =>
            Effect.succeed({ subject: "Refused", body: "", branch: "feature/refused" }),
        },
      });
      const error = yield* runStackedAction(
        manager,
        { cwd: repoDir, action: "commit", featureBranch: true },
        {
          guardCheckoutMove: (checkout) =>
            Effect.fail(
              new GitCommandError({
                operation: "test",
                command: "git checkout",
                cwd: checkout,
                detail: "busy",
              }),
            ),
        },
      ).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "GitCommandError", detail: "busy" });
      expect((yield* runGit(repoDir, ["branch", "--list"])).stdout.trim()).toBe("* main");
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(headBefore);
      expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout.trim()).toBe("M README.md");
    }),
  );

  it.effect(
    "pushes and creates PR from a no-upstream branch when local commits are ahead of base",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/no-upstream-pr"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "feature\n");

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListSequence: [
              [],
              [
                {
                  number: 77,
                  title: "Add no-upstream PR flow",
                  url: "https://github.com/aislopware/sample-app/pull/77",
                  baseRefName: "main",
                  headRefName: "feature/no-upstream-pr",
                },
              ],
            ],
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.branch.status).toBe("skipped_not_requested");
        expect(result.commit.status).toBe("created");
        expect(result.push.status).toBe("pushed");
        expect(result.push.setUpstream).toBe(true);
        expect(result.pr.status).toBe("created");
        expect(
          yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        ).toBe("origin/feature/no-upstream-pr");
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "main" && call.headSelector === "feature/no-upstream-pr",
          ),
        ).toBe(true);
      }),
  );

  it.effect(
    "allows worktree turn startup after checkout while push still excludes branch changes and cleanup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.realPath(yield* makeTempDir("onicode-git-manager-"));
        const syncFs = FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) });
        yield* initRepo(cwd);
        yield* runGit(cwd, ["remote", "add", "origin", yield* createBareRemote()]);
        yield* fs.writeFileString(NodePath.join(cwd, "feature.txt"), "feature\n");
        const gate = {
          matches: (args: ReadonlyArray<string>) => args.includes("push"),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { manager } = yield* makeManager({ gitSpawnGate: gate });
        const workflow = yield* GitWorkflowService.make.pipe(
          Effect.provideService(GitManager.GitManager, manager),
          Effect.provide(
            Layer.mergeAll(
              SharedCheckoutGuard.layerAllowAll,
              VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
            ),
          ),
        );

        const events: string[] = [];
        const record = (name: string) => Effect.sync(() => events.push(name));
        const action = yield* workflow
          .runStackedAction(
            { cwd, actionId: "publish", action: "commit_push", featureBranch: true },
            {
              progressReporter: {
                publish: (event) =>
                  event.kind === "phase_started" && event.phase === "branch"
                    ? Effect.gen(function* () {
                        yield* withTurnStartLease(syncFs, path, cwd, record("start")).pipe(
                          Effect.forkChild({ startImmediately: true }),
                        );
                        events.push("checkout");
                      })
                    : Effect.void,
              },
            },
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(gate.reached);
        const checkout = yield* withGitCheckoutLease(syncFs, path, cwd, record("switch")).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const later = yield* withTurnStartLease(syncFs, path, cwd, record("later")).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const cleanup = yield* withWorkspaceLease(syncFs, path, cwd, record("cleanup")).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const duringPush = [...events];
        yield* Deferred.succeed(gate.release, undefined);
        expect((yield* Fiber.join(action)).push.status).toBe("pushed");
        yield* Fiber.join(checkout);
        yield* Fiber.join(later);
        yield* Fiber.join(cleanup);
        expect(duringPush).toEqual(["checkout", "start"]);
        expect(events.indexOf("switch")).toBeLessThan(events.indexOf("later"));
      }),
  );

  it.effect("pushes existing commits without committing dirty worktree changes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/push-dirty"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "push-dirty.txt"), "push dirty\n");
      yield* runGit(repoDir, ["add", "push-dirty.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Push dirty branch"]);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".vercel"));
      NodeFS.writeFileSync(NodePath.join(repoDir, ".vercel", "project.json"), "{}\n");

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "push",
      });

      expect(result.commit.status).toBe("skipped_not_requested");
      expect(result.push.status).toBe("pushed");
      expect(result.pr.status).toBe("skipped_not_requested");
      expect(
        yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toContain("?? .vercel/");
      expect(
        yield* runGit(remoteDir, [
          "--git-dir=.",
          "log",
          "-1",
          "--pretty=%s",
          "feature/push-dirty",
        ]).pipe(Effect.map((output) => output.stdout.trim())),
      ).toBe("Push dirty branch");
    }),
  );

  it.effect("changes nothing when the confirmed branch is no longer checked out", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/moved"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Feature work"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "moved.txt"), "moved\n");

      const { manager } = yield* makeManager();
      for (const action of ["push", "commit_push"] as const) {
        const error = yield* runStackedAction(manager, {
          cwd: repoDir,
          action,
          expectedBranch: "main",
        }).pipe(Effect.flip);
        expect(error.message).toContain(`main is no longer checked out at ${repoDir}.`);
      }

      expect(
        yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe("Feature work");
      expect(
        yield* runGit(remoteDir, ["--git-dir=.", "branch", "--list"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe("");

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "push",
        expectedBranch: "feature/moved",
      });
      expect(result.push.status).toBe("pushed");
    }),
  );

  it.effect("commits nothing when the checkout moves while the message is generated", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["branch", "feature/moved"]);
      const tip = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      NodeFS.writeFileSync(NodePath.join(repoDir, "moved.txt"), "moved\n");

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: () =>
            Effect.sync(() => {
              NodeChildProcess.execFileSync("git", ["switch", "--quiet", "feature/moved"], {
                cwd: repoDir,
              });
              return { subject: "Moved change", body: "" };
            }),
        },
      });
      const error = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
        expectedBranch: "main",
      }).pipe(Effect.flip);

      expect(error.message).toContain(`main is no longer checked out at ${repoDir}.`);
      for (const branch of ["main", "feature/moved"]) {
        expect((yield* runGit(repoDir, ["rev-parse", branch])).stdout.trim()).toBe(tip);
      }
      expect((yield* runGit(repoDir, ["diff", "--cached", "--name-only"])).stdout.trim()).toBe("");
    }),
  );

  it.effect("pushes the confirmed branch when the checkout moves during the push", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "HEAD:main"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/moved"]);
      const initial = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["config", "push.default", "current"]);
      yield* runGit(repoDir, ["switch", "-c", "feature/moved"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Feature work"]);
      yield* runGit(repoDir, ["switch", "main"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Main work"]);
      const mainTip = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const gate = {
        matches: (args: ReadonlyArray<string>) =>
          args.join(" ") === "config --get branch.main.remote",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({ gitSpawnGate: gate });

      const action = yield* Effect.forkChild(
        runStackedAction(manager, { cwd: repoDir, action: "push", expectedBranch: "main" }),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(repoDir, ["switch", "feature/moved"]);
      yield* Deferred.succeed(gate.release, undefined);
      const result = yield* Fiber.join(action);

      expect(result.push.status).toBe("pushed");
      const remoteTip = (branch: string) =>
        runGit(remoteDir, ["--git-dir=.", "rev-parse", branch]).pipe(
          Effect.map((output) => output.stdout.trim()),
        );
      expect(yield* remoteTip("main")).toBe(mainTip);
      expect(yield* remoteTip("feature/moved")).toBe(initial);
    }),
  );

  it.effect("opens no request for another branch when the checkout moves during the push", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["switch", "-c", "feature/other"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Other work"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/other"]);
      yield* runGit(repoDir, ["switch", "-c", "feature/started", "main"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/started"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Started work"]);
      const startedTip = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const gate = {
        // The push's own status read, after it learned which branch is checked out.
        matches: (args: ReadonlyArray<string>) =>
          args.slice(0, 3).join(" ") === "rev-list --left-right --count",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager, providerCalls } = yield* makeManager({ gitSpawnGate: gate });

      const action = yield* Effect.forkChild(
        runStackedAction(manager, { cwd: repoDir, action: "create_pr" }).pipe(Effect.flip),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(repoDir, ["switch", "feature/other"]);
      yield* Deferred.succeed(gate.release, undefined);
      const error = yield* Fiber.join(action);

      expect(error.message).toContain(`feature/started is no longer checked out at ${repoDir}.`);
      expect(
        (yield* runGit(remoteDir, ["--git-dir=.", "rev-parse", "feature/started"])).stdout.trim(),
      ).toBe(startedTip);
      expect(providerCalls.map((call) => call.operation)).not.toContain("createChangeRequest");
      expect(providerCalls).not.toContainEqual(
        expect.objectContaining({ headSelector: "feature/other" }),
      );
    }),
  );

  it.effect("finishes a pushed commit when the final status read fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-after-push"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");
      const gate = {
        matches: (args: ReadonlyArray<string>) => args[0] === "push",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const events: GitActionProgressEvent[] = [];
      const { manager } = yield* makeManager({ gitSpawnGate: gate });

      const action = yield* Effect.forkChild(
        runStackedAction(
          manager,
          { cwd: repoDir, action: "commit_push", commitMessage: "Status after push" },
          {
            progressReporter: {
              publish: (event) =>
                Effect.sync(() => {
                  events.push(event);
                }),
            },
          },
        ),
      );
      yield* Deferred.await(gate.reached);
      NodeFS.appendFileSync(NodePath.join(repoDir, ".git", "config"), "\n[broken\n");
      yield* Deferred.succeed(gate.release, undefined);
      const result = yield* Fiber.join(action);

      expect(result.push.status).toBe("pushed");
      expect(result.toast.cta).toEqual({ kind: "none" });
      expect(events.at(-1)?.kind).toBe("action_finished");
      expect(
        (yield* runGit(remoteDir, [
          "--git-dir=.",
          "log",
          "-1",
          "--pretty=%s",
          "feature/status-after-push",
        ])).stdout.trim(),
      ).toBe("Status after push");
    }),
  );

  it.effect("hands the branch base to the host when a failed first push is retried", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "HEAD:main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/retried-push", "--track", "origin/main"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "retried.txt"), "retried\n");
      yield* runGit(repoDir, ["add", "retried.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Retried push"]);
      const rejectOnce = NodePath.join(remoteDir, "reject-once");
      NodeFS.writeFileSync(rejectOnce, "");
      NodeFS.writeFileSync(
        NodePath.join(remoteDir, "hooks", "pre-receive"),
        `#!/bin/sh\nif [ -f "${rejectOnce}" ]; then rm "${rejectOnce}"; exit 1; fi\n`,
        { mode: 0o755 },
      );

      const recorded: Array<{ branch: string; baseBranch: string }> = [];
      const { service } = createFakeSourceControlProvider();
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...service,
          recordBranchBase: ({ branch, baseBranch }) =>
            Effect.sync(() => {
              recorded.push({ branch, baseBranch });
            }),
        },
      });
      const failed = yield* runStackedAction(manager, { cwd: repoDir, action: "push" }).pipe(
        Effect.flip,
      );
      expect(failed).toBeDefined();
      const result = yield* runStackedAction(manager, { cwd: repoDir, action: "push" });

      expect(result.push.status).toBe("pushed");
      expect(recorded).toEqual([{ branch: "feature/retried-push", baseBranch: "main" }]);
    }),
  );

  it.effect("create_pr targets the remote default branch when it is not main", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:master"]);
      yield* runGit(repoDir, ["fetch", "origin"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "master"]);

      yield* runGit(repoDir, ["checkout", "-b", "feature/master-default"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "master-default.txt"), "master default\n");
      yield* runGit(repoDir, ["add", "master-default.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Master default"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          // Mirrors a provider that cannot report a default branch, as the Azure
          // DevOps CLI does when it cannot detect the repository.
          defaultBranch: "",
          prListSequence: [
            [],
            [
              {
                number: 505,
                title: "Master default",
                url: "https://github.com/aislopware/sample-app/pull/505",
                baseRefName: "master",
                headRefName: "feature/master-default",
              },
            ],
          ],
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "create_pr",
      });

      expect(result.pr.status).toBe("created");
      expect(
        created(providerCalls).some(
          (call) => call.baseRefName === "master" && call.headSelector === "feature/master-default",
        ),
      ).toBe(true);
    }),
  );

  it.effect.each([
    { localBranch: "develop" },
    // Pushes to origin's develop under a name that differs from the base.
    { localBranch: "origin/develop" },
  ] as const)(
    "commit_push_pr refuses to commit or push on the default branch when origin/HEAD is missing ($localBranch)",
    ({ localBranch }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", "main", "develop"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
        if (localBranch !== "develop") yield* runGit(repoDir, ["checkout", "-b", localBranch]);
        const readRemoteDevelop = runGit(repoDir, [
          "ls-remote",
          "origin",
          "refs/heads/develop",
        ]).pipe(Effect.map((output) => output.stdout));
        const remoteBefore = yield* readRemoteDevelop;
        const localBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
        NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");

        const { manager } = yield* makeManager({
          providerScenario: { defaultBranch: "develop", prListSequence: [[], []] },
        });

        const error = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        }).pipe(Effect.flip);

        expect(yield* readRemoteDevelop).toBe(remoteBefore);
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(localBefore);
        expect(error.message).toContain("develop is the base branch");
      }),
  );

  it.effect("commit_push_pr on the default branch returns its open PR into another base", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      const releasePr = {
        number: 43,
        title: "Release",
        url: "https://github.com/aislopware/sample-app/pull/43",
        baseRefName: "release",
        headRefName: "main",
      };

      const { manager } = yield* makeManager({
        providerScenario: { defaultBranch: "main", prListSequence: [[releasePr], [releasePr]] },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      });

      expect(result.pr.status).toBe("opened_existing");
      expect(result.pr.number).toBe(43);
    }),
  );

  it.effect(
    "commit_push_pr publishes a branch that tracks the default branch under its own name",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", "main", "develop"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
        yield* runGit(repoDir, ["checkout", "-b", "onicode/feature", "--track", "origin/develop"]);
        const readRemoteDevelop = runGit(repoDir, [
          "ls-remote",
          "origin",
          "refs/heads/develop",
        ]).pipe(Effect.map((output) => output.stdout));
        const remoteBefore = yield* readRemoteDevelop;
        NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            defaultBranch: "develop",
            prListSequence: [
              [],
              [
                {
                  number: 506,
                  title: "Feature",
                  url: "https://github.com/aislopware/sample-app/pull/506",
                  baseRefName: "develop",
                  headRefName: "onicode/feature",
                },
              ],
            ],
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("created");
        expect(yield* readRemoteDevelop).toBe(remoteBefore);
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "develop" && call.headSelector === "onicode/feature",
          ),
        ).toBe(true);
      }),
  );

  it.effect("create_pr reports a created PR when the lookup after creation fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/lookup-after-create"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "lookup.txt"), "lookup\n");
      yield* runGit(repoDir, ["add", "lookup.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Lookup after create"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/lookup-after-create"]);

      const { service: github } = createFakeSourceControlProvider();
      let created = false;
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...github,
          createChangeRequest: (input) =>
            github.createChangeRequest(input).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  created = true;
                }),
              ),
            ),
          listChangeRequests: (input) =>
            created
              ? Effect.fail(
                  new SourceControlProviderFailure({
                    provider: github.kind,
                    operation: "listChangeRequests",
                    cwd: input.cwd,
                    detail: "GitHub API rate limit exceeded.",
                  }),
                )
              : github.listChangeRequests(input),
        },
      });

      const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

      expect(created).toBe(true);
      expect(result.pr).toMatchObject({
        status: "created",
        headBranch: "feature/lookup-after-create",
      });
      expect(result.pr.url).toBeUndefined();
    }),
  );

  it.effect("returns existing PR metadata for commit/push/pr action", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/existing-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/existing-pr"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 42,
                title: "Existing PR",
                url: "https://github.com/aislopware/sample-app/pull/42",
                baseRefName: "main",
                headRefName: "feature/existing-pr",
              },
            ],
          ],
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("opened_existing");
      expect(result.pr.number).toBe(42);
      expect(result.toast).toEqual({
        title: "Opened PR #42",
        description: "Existing PR",
        cta: {
          kind: "open_pr",
          label: "View PR",
          url: "https://github.com/aislopware/sample-app/pull/42",
        },
      });
      expect(providerCalls.some((call) => call.operation === "getChangeRequest")).toBe(false);
    }),
  );

  it.effect("matches a host's mounted heads without confusing forks sharing a branch", () =>
    Effect.sync(() => {
      // A host that serves repositories below a mount names them without it.
      const repositoryNameFromRemoteUrl = (url: string) =>
        url.replace(/^https:\/\/[^/]+\/forgejo\//u, "").replace(/\.git$/u, "");
      for (const owner of ["maria", "reviewer"]) {
        const pr = {
          number: 42,
          title: "Greeting",
          url: "https://forgejo.example/forgejo/maria/project/pulls/42",
          baseRefName: "main",
          headRefName: "greeting",
          state: "open" as const,
          isDraft: false,
          closedAt: null,
          mergedAt: null,
          updatedAt: Option.none(),
          isCrossRepository: owner !== "maria",
          headRepositoryNameWithOwner: `${owner}/project`,
          headRepositoryOwnerLogin: owner,
        };
        const repository = GitManager.parseRepositoryNameWithOwnerFromRemoteUrl(
          `https://forgejo.example/forgejo/${owner}/project.git`,
          { repositoryNameFromRemoteUrl },
        );
        expect(repository).toBe(`${owner}/project`);
        const context = {
          headBranch: "greeting",
          headRepositoryNameWithOwner: repository,
          headRepositoryOwnerLogin: repository?.split("/")[0] ?? null,
          isCrossRepository: owner !== "maria",
        };
        expect(GitManager.matchesBranchHeadContext(pr, context)).toBe(true);
        expect(
          GitManager.matchesBranchHeadContext(pr, {
            ...context,
            headRepositoryNameWithOwner: "other/project",
            headRepositoryOwnerLogin: "other",
          }),
        ).toBe(false);
      }
      expect(
        GitManager.parseRepositoryNameWithOwnerFromRemoteUrl(
          "https://gitlab.example/group/maria/project.git",
          {},
        ),
      ).toBe("group/maria/project");
    }),
  );

  it.effect("rejects same-repo PR metadata when matching a cross-repo head context", () =>
    Effect.sync(() => {
      const headContext = {
        headBranch: "statemachine",
        headRepositoryNameWithOwner: "aislopware/sample-app",
        headRepositoryOwnerLogin: "aislopware",
        isCrossRepository: true,
      };

      expect(
        GitManager.matchesBranchHeadContext(
          {
            number: 41,
            title: "Same-repo PR",
            url: "https://github.com/aislopware/sample-app/pull/41",
            baseRefName: "main",
            headRefName: "statemachine",
            state: "open",
            updatedAt: Option.none(),
            isCrossRepository: false,
            headRepositoryNameWithOwner: "aislopware/sample-app",
            headRepositoryOwnerLogin: "aislopware",
          },
          headContext,
        ),
      ).toBe(false);

      expect(
        GitManager.matchesBranchHeadContext(
          {
            number: 142,
            title: "Fork PR",
            url: "https://github.com/aislopware/sample-app/pull/142",
            baseRefName: "main",
            headRefName: "statemachine",
            state: "open",
            updatedAt: Option.none(),
            isCrossRepository: true,
            headRepositoryNameWithOwner: "aislopware/sample-app",
            headRepositoryOwnerLogin: "aislopware",
          },
          headContext,
        ),
      ).toBe(true);
    }),
  );

  it.effect("matches a same-repo PR when the remote URL still uses a renamed repository slug", () =>
    Effect.sync(() => {
      // origin is https://github.com/octo/old-name; GitHub lists the PR under the current name.
      const headContext = {
        headBranch: "feature/renamed",
        headRepositoryNameWithOwner: "octo/old-name",
        headRepositoryOwnerLogin: "octo",
        isCrossRepository: false,
      };

      expect(
        GitManager.matchesBranchHeadContext(
          {
            number: 169,
            title: "Draft PR",
            url: "https://github.com/octo/new-name/pull/169",
            baseRefName: "main",
            headRefName: "feature/renamed",
            state: "open",
            updatedAt: Option.none(),
            isCrossRepository: false,
            headRepositoryNameWithOwner: "octo/new-name",
            headRepositoryOwnerLogin: "octo",
          },
          headContext,
        ),
      ).toBe(true);
    }),
  );

  it.effect("accepts fork PR metadata when origin is the fork checkout remote", () =>
    Effect.sync(() => {
      const headContext = {
        headBranch: "onicode/git-audit-stability",
        headRepositoryNameWithOwner: "justsomelegs/onicode",
        headRepositoryOwnerLogin: "justsomelegs",
        isCrossRepository: false,
      };

      expect(
        GitManager.matchesBranchHeadContext(
          {
            number: 2284,
            title: "Improve branch mismatch warnings",
            url: "https://github.com/aislopware/onicode/pull/2284",
            baseRefName: "main",
            headRefName: "onicode/git-audit-stability",
            state: "open",
            updatedAt: Option.none(),
            isCrossRepository: true,
            headRepositoryNameWithOwner: "justsomelegs/onicode",
            headRepositoryOwnerLogin: "justsomelegs",
          },
          headContext,
        ),
      ).toBe(true);
    }),
  );

  it.effect("create_pr sends bounded checks to the model and omits rolled-back runs", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/thread-context"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "thread-context.txt"), "context\n");
      yield* runGit(repoDir, ["add", "thread-context.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Thread context"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      const threadId = ThreadId.make("thread:pr-thread-context");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const createdAt = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
      const run = (ordinal: number, status: "completed" | "rolled_back") => ({
        id: RunId.make(`run:pr-thread-context:${ordinal}`),
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:pr-thread-context:${ordinal}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: createdAt,
        startedAt: createdAt,
        completedAt: createdAt,
        checkpointId: null,
        contextHandoffId: null,
      });
      const itemBase = (ordinal: number, runId: RunId) => ({
        id: TurnItemId.make(`item:pr-thread-context:${ordinal}`),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: createdAt,
        completedAt: createdAt,
        updatedAt: createdAt,
      });
      let generatedThreadContext: string | undefined;
      let generatedPrompt = "";
      const writer = fromRunner("test", (request) => {
        generatedPrompt = request.prompt;
        return decodeJsonReply(request, "test", '{"title":"Thread context","body":"Body"}');
      });

      const { manager } = yield* makeManager({
        textGeneration: {
          generatePrContent: (input) => {
            generatedThreadContext = input.threadContext;
            return writer.generatePrContent(input);
          },
        },
        seed: Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const completedRun = run(1, "completed");
          const abandonedRun = run(2, "rolled_back");
          yield* store.apply({
            id: EventId.make("event:pr-thread-context:thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: createdAt,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project:pr-thread-context"),
              title: "PR thread context",
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: repoDir,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              createdAt,
              updatedAt: createdAt,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
          for (const payload of [completedRun, abandonedRun]) {
            yield* store.apply({
              id: EventId.make(`event:pr-thread-context:run:${payload.ordinal}`),
              type: "run.updated",
              threadId,
              runId: payload.id,
              occurredAt: createdAt,
              payload,
            });
          }
          const items = [
            {
              ...itemBase(1, completedRun.id),
              type: "user_message" as const,
              messageId: completedRun.userMessageId,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              text: "Make the PR writer see the thread",
              attachments: [],
            },
            {
              ...itemBase(3, completedRun.id),
              type: "command_execution" as const,
              input: "vp test run",
              output: `${"collecting tests\n".repeat(4_000)}Tests 12 passed`,
              exitCode: 0,
            },
            {
              ...itemBase(4, completedRun.id),
              type: "command_execution" as const,
              input: "vp lint",
              output: "2 lint errors",
              exitCode: 1,
            },
            {
              ...itemBase(6, completedRun.id),
              type: "command_execution" as const,
              input: "vp run split-tail",
              output: `😀${"b".repeat(1_999)}`,
              exitCode: 0,
            },
            {
              ...itemBase(7, completedRun.id),
              type: "command_execution" as const,
              input: "vp run whole-tail",
              output: `a😀${"c".repeat(1_998)}`,
              exitCode: 0,
            },
            {
              ...itemBase(5, abandonedRun.id),
              type: "command_execution" as const,
              input: "vp run abandoned",
              output: "abandoned output",
              exitCode: 0,
            },
          ];
          for (const payload of items) {
            yield* store.apply({
              id: EventId.make(`event:pr-thread-context:${payload.id}`),
              type: "turn-item.updated",
              threadId,
              runId: payload.runId,
              occurredAt: createdAt,
              payload,
            });
          }
        }),
      });

      yield* manager.runStackedAction({
        actionId: "test-action-id",
        cwd: repoDir,
        action: "create_pr",
        threadId,
      });

      expect(generatedPrompt).toContain("Command: vp test run\nExit code: 0");
      expect(generatedPrompt).toContain("Tests 12 passed");
      expect(generatedPrompt).toContain("Make the PR writer see the thread");
      expect(generatedPrompt).toContain("Command: vp lint\nExit code: 1");
      expect(generatedPrompt).toContain("2 lint errors");
      expect(generatedPrompt).toContain(`Exit code: 0\n[truncated]\n${"b".repeat(1_999)}`);
      expect(generatedPrompt).toContain(`Exit code: 0\n[truncated]\n😀${"c".repeat(1_998)}`);
      expect(generatedPrompt.isWellFormed()).toBe(true);
      expect(generatedPrompt).not.toContain("vp run abandoned");
      expect(generatedPrompt).not.toContain("abandoned output");
      expect(Buffer.byteLength(generatedThreadContext ?? "")).toBeLessThanOrEqual(16_000);
    }),
  );

  const claudeWorkProvider: ServerProvider = {
    instanceId: ProviderInstanceId.make("claude_work"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Work account",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-27T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };

  const seedPrThread = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly worktreePath: string;
    readonly forkedFrom?: { readonly threadId: ThreadId; readonly runId: RunId };
    readonly runs: ReadonlyArray<{
      readonly modelSelection: ModelSelection;
      readonly text: string;
      readonly status?: "rolled_back";
      /** The start failed before the provider took the prompt, as a refused model does. */
      readonly startFailed?: true;
      /** A steer restarted the run onto this selection after its first attempt reached another. */
      readonly restartedFrom?: ModelSelection;
    }>;
  }) {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId } = input;
    const createdAt = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
    // A thread with no runs keeps the picker's selection, which nothing ran on.
    const modelSelection = input.runs[0]?.modelSelection ?? {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-picker",
    };
    yield* store.apply({
      id: EventId.make(`event:${threadId}:thread`),
      type: "thread.created",
      threadId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: createdAt,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:pr-thread-model"),
        title: "PR thread model",
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: input.worktreePath,
        activeProviderThreadId: null,
        lineage: input.forkedFrom
          ? {
              parentThreadId: input.forkedFrom.threadId,
              relationshipToParent: "fork",
              rootThreadId: input.forkedFrom.threadId,
            }
          : { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: input.forkedFrom ? { type: "run", ...input.forkedFrom } : null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    for (const [index, spec] of input.runs.entries()) {
      const ordinal = index + 1;
      const runId = RunId.make(`run:${threadId}:${ordinal}`);
      const messageId = MessageId.make(`message:${threadId}:${ordinal}`);
      const attemptId = RunAttemptId.make(`attempt:${threadId}:${ordinal}`);
      const nodeId = NodeId.make(`node:${threadId}:${ordinal}`);
      const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
      yield* store.apply({
        id: EventId.make(`event:${threadId}:run:${ordinal}`),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: createdAt,
        payload: {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: spec.modelSelection.instanceId,
          modelSelection: spec.modelSelection,
          providerThreadId: null,
          userMessageId: messageId,
          rootNodeId: null,
          activeAttemptId: attemptId,
          status: spec.status ?? (spec.startFailed ? "failed" : "completed"),
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: createdAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const attempts = [
        ...(spec.restartedFrom === undefined
          ? []
          : [
              {
                id: RunAttemptId.make(`attempt:${threadId}:${ordinal}:superseded`),
                providerInstanceId: spec.restartedFrom.instanceId,
                reason: "initial" as const,
                status: "superseded" as const,
                delivered: true,
              },
            ]),
        {
          id: attemptId,
          providerInstanceId: spec.modelSelection.instanceId,
          reason:
            spec.restartedFrom === undefined ? ("initial" as const) : ("steering_restart" as const),
          status: spec.startFailed ? ("failed" as const) : ("completed" as const),
          delivered: !spec.startFailed,
        },
      ];
      for (const [attemptIndex, attempt] of attempts.entries()) {
        yield* store.apply({
          id: EventId.make(`event:${threadId}:attempt:${attempt.id}`),
          type: "run-attempt.updated",
          threadId,
          runId,
          occurredAt: createdAt,
          payload: {
            id: attempt.id,
            runId,
            attemptOrdinal: attemptIndex + 1,
            rootNodeId: nodeId,
            providerInstanceId: attempt.providerInstanceId,
            providerThreadId,
            providerTurnId: null,
            reason: attempt.reason,
            status: attempt.status,
            startedAt: createdAt,
            completedAt: createdAt,
          },
        });
        if (!attempt.delivered) continue;
        yield* store.apply({
          id: EventId.make(`event:${threadId}:provider-turn:${attempt.id}`),
          type: "provider-turn.updated",
          threadId,
          runId,
          nodeId,
          occurredAt: createdAt,
          payload: {
            id: ProviderTurnId.make(`provider-turn:${attempt.id}`),
            providerThreadId,
            nodeId,
            runAttemptId: attempt.id,
            nativeTurnRef: null,
            ordinal: ordinal * 10 + attemptIndex,
            status: "completed",
            startedAt: createdAt,
            completedAt: createdAt,
          },
        });
      }
      yield* store.apply({
        id: EventId.make(`event:${threadId}:item:${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: createdAt,
        payload: {
          id: TurnItemId.make(`item:${threadId}:${ordinal}`),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed",
          title: null,
          startedAt: createdAt,
          completedAt: createdAt,
          updatedAt: createdAt,
          type: "user_message",
          messageId,
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          text: spec.text,
          attachments: [],
        },
      });
    }
  });

  const createPrPrompt = Effect.fnUntraced(function* (
    seed: (
      worktreePath: string,
    ) => Effect.Effect<
      void,
      ProjectionStore.ProjectionStoreV2Error,
      ProjectionStore.ProjectionStoreV2
    >,
    threadId: ThreadId,
  ) {
    const repoDir = yield* makeTempDir("onicode-git-manager-");
    yield* initRepo(repoDir);
    yield* runGit(repoDir, ["checkout", "-b", "feature/thread-model"]);
    NodeFS.writeFileSync(NodePath.join(repoDir, "thread-model.txt"), "model\n");
    yield* runGit(repoDir, ["add", "thread-model.txt"]);
    yield* runGit(repoDir, ["commit", "-m", "Thread model"]);
    const remoteDir = yield* createBareRemote();
    yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    let generatedPrompt = "";
    const writer = fromRunner("test", (request) => {
      generatedPrompt = request.prompt;
      return decodeJsonReply(request, "test", '{"title":"Thread model","body":"Body"}');
    });
    const { manager } = yield* makeManager({
      serverSettings: {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.1-terra",
        },
      },
      textGeneration: { generatePrContent: writer.generatePrContent },
      providers: [claudeWorkProvider],
      seed: seed(repoDir),
    });
    yield* manager.runStackedAction({
      actionId: "test-action-id",
      cwd: repoDir,
      action: "create_pr",
      threadId,
    });
    return generatedPrompt;
  });

  it.effect("create_pr tells the writer which model and harness made the change", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:pr-thread-model");
      const instanceId = claudeWorkProvider.instanceId;
      const prompt = yield* createPrPrompt(
        (worktreePath) =>
          seedPrThread({
            threadId,
            worktreePath,
            runs: [
              {
                modelSelection: { instanceId, model: "claude-opus-5-5" },
                text: "Add the thread model file",
              },
              {
                modelSelection: { instanceId, model: "claude-haiku-5-5" },
                text: "Undo that",
                status: "rolled_back",
              },
              {
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claude_removed"),
                  model: "claude-sonnet-5-5",
                },
                text: "Polish the file",
              },
              {
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-6.2-sol",
                },
                text: "Switch models and review",
                startFailed: true,
              },
              {
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-6.2-luna",
                },
                text: "Steer onto another model",
                startFailed: true,
                restartedFrom: { instanceId, model: "claude-opus-5-5" },
              },
            ],
          }),
        threadId,
      );

      expect(prompt).toContain("Add the thread model file");
      expect(prompt).toContain('- model "claude-opus-5-5", harness Claude\n');
      expect(prompt).toContain('- model "claude-sonnet-5-5", harness unknown\n');
      expect(prompt).not.toContain("Work account");
      expect(prompt).not.toContain("claude_removed");
      expect(prompt).not.toContain("claude-haiku-5-5");
      expect(prompt).not.toContain("gpt-6.2-sol");
      expect(prompt).toContain("Steer onto another model");
      expect(prompt).not.toContain("gpt-6.2-luna");
    }),
  );

  it.effect.each([
    {
      name: "no run reached the provider",
      runs: [
        {
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
          },
          text: "Try the refused model",
          startFailed: true as const,
        },
      ],
    },
    // Only imported history, which has no runs, credits the thread's own selection.
    { name: "the thread has no history", runs: [] },
  ])("create_pr credits no model when $name", ({ runs }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread:pr-thread-uncredited-${runs.length}`);
      const prompt = yield* createPrPrompt(
        (worktreePath) => seedPrThread({ threadId, worktreePath, runs }),
        threadId,
      );

      for (const run of runs) expect(prompt).toContain(run.text);
      expect(prompt).not.toContain("Implementation metadata");
      expect(prompt).not.toContain("gpt-6.2-picker");
    }),
  );

  it.effect("create_pr credits the models a fork inherited its history from", () =>
    Effect.gen(function* () {
      const sourceThreadId = ThreadId.make("thread:pr-fork-source");
      const forkThreadId = ThreadId.make("thread:pr-fork");
      const prompt = yield* createPrPrompt(
        (worktreePath) =>
          Effect.gen(function* () {
            yield* seedPrThread({
              threadId: sourceThreadId,
              worktreePath,
              runs: [
                {
                  modelSelection: {
                    instanceId: claudeWorkProvider.instanceId,
                    model: "claude-opus-5-5",
                  },
                  text: "Implement the thread model file",
                },
              ],
            });
            yield* seedPrThread({
              threadId: forkThreadId,
              worktreePath,
              forkedFrom: {
                threadId: sourceThreadId,
                runId: RunId.make(`run:${sourceThreadId}:1`),
              },
              runs: [
                {
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-6.2",
                  },
                  text: "Review the change",
                },
              ],
            });
            // Rolling the source back afterwards leaves the work the fork inherited in place.
            const store = yield* ProjectionStore.ProjectionStoreV2;
            const [sourceRun] = (yield* store.getThreadRecords(sourceThreadId, ["runs"])).runs;
            yield* store.apply({
              id: EventId.make(`event:${sourceThreadId}:rollback`),
              type: "run.updated",
              threadId: sourceThreadId,
              runId: sourceRun!.id,
              occurredAt: sourceRun!.requestedAt,
              payload: { ...sourceRun!, status: "rolled_back" },
            });
          }),
        forkThreadId,
      );

      expect(prompt).toContain("Implement the thread model file");
      expect(prompt).toContain('- model "claude-opus-5-5", harness Claude\n');
      expect(prompt).toContain('- model "gpt-6.2", harness Codex\n');
    }),
  );

  it.effect.each(["commit", "short-commit", "tag", "revision"] as const)(
    "creates a PR against the default branch with a legacy %s base setting",
    (kind) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", "main", "trunk"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "trunk"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/legacy-base"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "feature\n");
        yield* runGit(repoDir, ["add", "feature.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
        const commit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["tag", "v1"]);
        const baseRef =
          kind === "commit"
            ? commit
            : kind === "short-commit"
              ? commit.slice(0, 12)
              : kind === "tag"
                ? "v1"
                : "HEAD~0";
        yield* runGit(repoDir, ["config", "branch.feature/legacy-base.gh-merge-base", baseRef]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/legacy-base"]);
        let generatedBase = "";
        let generatedSummary = "";
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: { defaultBranch: "trunk", prListSequence: [[], []] },
          textGeneration: {
            generatePrContent: (input) => {
              generatedBase = input.baseBranch;
              generatedSummary = input.commitSummary;
              return Effect.succeed({ title: "Feature PR", body: "Feature body" });
            },
          },
        });

        const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

        expect(result.pr.status).toBe("created");
        expect(generatedBase).toBe("trunk");
        expect(generatedSummary).toContain("Feature commit");
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "trunk" && call.headSelector === "feature/legacy-base",
          ),
        ).toBe(true);
      }),
  );
});
