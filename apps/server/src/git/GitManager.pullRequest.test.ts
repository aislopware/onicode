// oxlint-disable effecttsgo/node-builtin-import -- builds real git repositories on disk with synchronous writes and git child processes
import { type PullRequestActionInput } from "@onicode/contracts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import {
  EventId,
  GitCommandError,
  PullRequestOperationError,
  ProjectId,
  SourceControlProviderError as SourceControlProviderFailure,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as SourceControlRateLimit from "@onicode/source-control-core/server/SourceControlRateLimit";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitManager from "./GitManager.ts";
import {
  type FakeProviderScenario,
  created,
  makeTempDir,
  runGit,
  initRepo,
  createBareRemote,
  configureVisibleRemoteUrlWithLocalRewrite,
  createFakeSourceControlProvider,
  runStackedAction,
  preparePullRequestThread,
  makeManager,
  layerGitManagerTest,
} from "./GitManager.testkit.ts";

it.layer(layerGitManagerTest)("GitManager - pull requests", (it) => {
  describe("createPullRequest and the repository's push hooks", () => {
    /** A feature branch with one unpushed commit, and hooks kept in the checkout as husky does. */
    const hookedRepo = Effect.fn(function* (
      host: Pick<FakeProviderScenario, "privateRemote" | "onPrivateRemote"> = {},
    ) {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["config", "core.hooksPath", ".husky"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/hooked"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
      yield* runGit(repoDir, ["add", "first.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "First commit"]);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".husky"));
      const ran = NodePath.join(yield* makeTempDir("onicode-hook-ran-"), "ran");
      const writeHook = (name: string, label = name) =>
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".husky", name),
          `#!/bin/sh\necho ${label} >> '${ran}'\n`,
          { mode: 0o755 },
        );
      const hooksRun = () =>
        NodeFS.existsSync(ran) ? [...new Set(NodeFS.readFileSync(ran, "utf8").split("\n"))] : [];
      const pushed = runGit(repoDir, ["ls-remote", "origin", "refs/heads/feature/hooked"]).pipe(
        Effect.map((result) => result.stdout.trim() !== ""),
      );
      const { manager } = yield* makeManager({
        providerScenario: { ...host, prListSequence: [[], [], [], []] },
      });
      const create = (pushHooks?: { readonly approvedDigest: string | null } | "off") =>
        manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          pushHooks,
          ...(host.privateRemote === undefined ? {} : { private: true }),
        });
      const isRefusedForHooks = Schema.is(GitManager.GitPushHooksUnapprovedError);
      /** The create that was refused for its hooks, as the caller that asks would read it. */
      const refused = (pushHooks: { readonly approvedDigest: string | null }) =>
        create(pushHooks).pipe(
          Effect.flip,
          Effect.filterOrElse(isRefusedForHooks, (error) =>
            Effect.die(new Error(`Expected a refusal for the hooks, got ${error.message}`)),
          ),
        );
      return { repoDir, remoteDir, writeHook, hooksRun, pushed, create, refused };
    });

    it.effect("runs them for a caller that needs no approval", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        yield* repo.create();
        expect(repo.hooksRun()).toContain("pre-push");
        expect(yield* repo.pushed).toBe(true);
      }),
    );

    it.effect("pushes nothing and runs none until they are approved", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        repo.writeHook("reference-transaction");
        const unapproved = yield* repo.refused({ approvedDigest: null });
        expect(unapproved).toMatchObject({
          _tag: "GitPushHooksUnapprovedError",
          cwd: repo.repoDir,
          branch: "feature/hooked",
          commands: [],
        });
        expect(unapproved.files.map((file) => NodeFS.realpathSync(file))).toEqual([
          NodePath.join(NodeFS.realpathSync(repo.repoDir), ".husky", "pre-push"),
          NodePath.join(NodeFS.realpathSync(repo.repoDir), ".husky", "reference-transaction"),
        ]);
        expect(repo.hooksRun()).toEqual([]);
        expect(yield* repo.pushed).toBe(false);

        // Approved as they are: both run, and the branch is pushed.
        yield* repo.create({ approvedDigest: unapproved.digest });
        expect(repo.hooksRun()).toEqual(
          expect.arrayContaining(["pre-push", "reference-transaction"]),
        );
        expect(yield* repo.pushed).toBe(true);
      }),
    );

    it.effect(
      "a private push refused for its hooks leaves the branch's push remote as it was",
      () =>
        Effect.gen(function* () {
          const companionDir = yield* createBareRemote();
          // The hook is edited after the early look, so the refusal comes as the push would start.
          const late = { edit: () => {} };
          const repo = yield* hookedRepo({
            privateRemote: { url: companionDir, repository: "aislopware/sample-app.private" },
            onPrivateRemote: () => late.edit(),
          });
          const pushRemote = runGit(repo.repoDir, ["config", "--list"]).pipe(
            Effect.map(
              (result) =>
                result.stdout
                  .split("\n")
                  .find((line) => line.startsWith("branch.feature/hooked.pushremote="))
                  ?.split("=")[1] ?? null,
            ),
          );
          const companionHeads = runGit(repo.repoDir, ["ls-remote", "--heads", companionDir]).pipe(
            Effect.map((result) => result.stdout.trim()),
          );
          repo.writeHook("pre-push");
          const first = yield* repo.refused({ approvedDigest: null });
          expect(yield* pushRemote).toBeNull();

          late.edit = () => repo.writeHook("pre-push", "edited");
          const second = yield* repo.refused({ approvedDigest: first.digest });
          expect(second.digest).not.toBe(first.digest);
          expect(yield* pushRemote).toBeNull();

          // One the person had set is put back.
          yield* runGit(repo.repoDir, ["config", "branch.feature/hooked.pushRemote", "origin"]);
          late.edit = () => repo.writeHook("pre-push", "edited again");
          yield* repo.refused({ approvedDigest: second.digest });
          expect(yield* pushRemote).toBe("origin");
          expect(yield* companionHeads).toBe("");
          expect(repo.hooksRun()).toEqual([]);

          // A push that starts keeps the companion as where the branch goes.
          late.edit = () => {};
          const third = yield* repo.refused({ approvedDigest: null });
          yield* repo.create({ approvedDigest: third.digest });
          expect(yield* pushRemote).toBe("aislopware");
          expect(yield* companionHeads).toContain("refs/heads/feature/hooked");
        }),
    );

    it.effect("an approval does not carry to hooks edited afterwards", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        const first = yield* repo.refused({ approvedDigest: null });
        repo.writeHook("pre-push", "edited");
        const second = yield* repo.refused({ approvedDigest: first.digest });
        expect(second.digest).not.toBe(first.digest);
        expect(repo.hooksRun()).toEqual([]);
        expect(yield* repo.pushed).toBe(false);
      }),
    );

    it.effect("pushes with hooks off when asked to", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        repo.writeHook("reference-transaction");
        yield* repo.create("off");
        expect(repo.hooksRun()).toEqual([]);
        expect(yield* repo.pushed).toBe(true);
      }),
    );

    // The remote's own hook runs while the push is under way, long after the hooks were read.
    const addsHookDuringPush = (repo: { readonly repoDir: string; readonly remoteDir: string }) => {
      const late = NodePath.join(repo.repoDir, ".husky", "reference-transaction");
      const ran = NodePath.join(
        repo.repoDir,
        "..",
        `late-hook-ran-${NodePath.basename(repo.repoDir)}`,
      );
      NodeFS.writeFileSync(
        NodePath.join(repo.remoteDir, "hooks", "pre-receive"),
        `#!/bin/sh\nprintf '#!/bin/sh\\necho late >> "%s"\\n' '${ran}' > '${late}'\nchmod +x '${late}'\n`,
        { mode: 0o755 },
      );
      return () => NodeFS.existsSync(ran);
    };

    it.effect("a hook that appears after the push starts does not run", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        const lateHookRan = addsHookDuringPush(repo);
        // No hook to run, so no approval is needed.
        yield* repo.create({ approvedDigest: null });
        expect(yield* repo.pushed).toBe(true);
        expect(
          NodeFS.existsSync(NodePath.join(repo.repoDir, ".husky", "reference-transaction")),
        ).toBe(true);
        expect(lateHookRan()).toBe(false);
      }),
    );

    it.effect("the same late hook runs for a caller that needs no approval", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        const lateHookRan = addsHookDuringPush(repo);
        yield* repo.create();
        expect(lateHookRan()).toBe(true);
      }),
    );
  });

  it.effect(
    "createPullRequest opens a named head branch from the worktree it is checked out in",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const siblingDir = NodePath.join(yield* makeTempDir("onicode-git-manager-sibling-"), "wt");
        yield* runGit(repoDir, ["worktree", "add", "-b", "feature/sibling", siblingDir]);
        NodeFS.writeFileSync(NodePath.join(siblingDir, "first.txt"), "first\n");
        yield* runGit(siblingDir, ["add", "first.txt"]);
        yield* runGit(siblingDir, ["commit", "-m", "First commit"]);
        yield* runGit(repoDir, ["branch", "feature/idle", "feature/sibling"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/thread"]);
        const remoteHead = (branch: string) =>
          runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
            Effect.map((result) => result.stdout.split("\t")[0]),
          );
        const open = (
          { manager }: { readonly manager: GitManager.GitManager["Service"] },
          headBranch: string,
          cwd = repoDir,
        ) =>
          manager.createPullRequest({
            cwd,
            headBranch,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
          });

        // A project opened through a symlink to a subdirectory is still this repository.
        NodeFS.mkdirSync(NodePath.join(repoDir, "packages", "app"), { recursive: true });
        const linkedDir = NodePath.join(yield* makeTempDir("onicode-git-manager-link-"), "app");
        NodeFS.symlinkSync(NodePath.join(repoDir, "packages", "app"), linkedDir);
        const sibling = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
        yield* open(sibling, "feature/sibling", linkedDir);
        expect(yield* remoteHead("feature/sibling")).toBe(
          (yield* runGit(siblingDir, ["rev-parse", "HEAD"])).stdout.trim(),
        );
        expect(created(sibling.providerCalls)).toMatchObject([{ headSelector: "feature/sibling" }]);

        // A branch no worktree has checked out is refused, never swapped for the caller's own.
        const refused = yield* makeManager();
        expect((yield* open(refused, "feature/idle").pipe(Effect.flip)).message).toContain(
          "feature/idle is not checked out in any worktree",
        );
        // A branch name that only prefixes another is not that branch.
        expect((yield* open(refused, "feature").pipe(Effect.flip)).message).toContain(
          "no local branch feature.",
        );
        // A worktree moved by hand leaves its old path listed; another repository there is not it.
        NodeFS.renameSync(siblingDir, `${siblingDir}-moved`);
        yield* initRepo(siblingDir);
        yield* runGit(siblingDir, ["checkout", "-b", "feature/sibling"]);
        expect((yield* open(refused, "feature/sibling").pipe(Effect.flip)).message).toContain(
          "is not a worktree of this repository now",
        );
        expect(created(refused.providerCalls)).toEqual([]);
        expect(yield* remoteHead("feature/idle")).toBe("");
        expect(yield* remoteHead("feature/thread")).toBe("");
      }),
  );

  it.effect(
    "createPullRequest handles own-checkout common-dir failure, Git < 2.24 worktreepath fallback, and non-git task folders",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-t25-a-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const siblingDir = NodePath.join(yield* makeTempDir("onicode-git-manager-t25-wt-"), "wt");
        yield* runGit(repoDir, ["worktree", "add", "-b", "feature/sibling", siblingDir]);
        NodeFS.writeFileSync(NodePath.join(siblingDir, "first.txt"), "first\n");
        yield* runGit(siblingDir, ["add", "first.txt"]);
        yield* runGit(siblingDir, ["commit", "-m", "First commit"]);
        yield* runGit(repoDir, ["branch", "feature/idle", "feature/sibling"]);

        // 1. Failing rev-parse --git-common-dir on the thread's own checkout must not blame the sibling.
        const ownFails = yield* makeManager({
          interceptGitExecute: (execInput, run) =>
            execInput.cwd === repoDir &&
            execInput.args[0] === "rev-parse" &&
            execInput.args[1] === "--git-common-dir"
              ? Effect.fail(
                  new GitCommandError({
                    operation: execInput.operation,
                    command: "git rev-parse --git-common-dir",
                    cwd: execInput.cwd,
                    detail: "fatal: simulated common-dir failure",
                  }),
                )
              : run(execInput),
        });
        const ownError = yield* ownFails.manager
          .createPullRequest({
            cwd: repoDir,
            headBranch: "feature/sibling",
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
          })
          .pipe(Effect.flip);
        expect(ownError.message).toContain(`Could not verify the repository at ${repoDir}`);
        expect(ownError.message).not.toContain("is not a worktree of this repository now");

        // 2. Git < 2.24 rejects %(worktreepath); fall back to for-each-ref + worktree list --porcelain,
        //    and run both stderr-classified plumbing commands under the C locale.
        const seenLocaleEnvs: Array<{
          readonly arg0: string;
          readonly env: Readonly<Record<string, string | undefined>> | undefined;
        }> = [];
        const oldGit = yield* makeManager({
          providerScenario: { prListSequence: [[], []] },
          interceptGitExecute: (execInput, run) => {
            if (
              execInput.operation === "GitManager.worktreeOfBranch.commonDir" ||
              execInput.operation === "GitManager.worktreeOfBranch"
            ) {
              seenLocaleEnvs.push({ arg0: execInput.args[0] ?? "", env: execInput.env });
            }
            return execInput.args[0] === "for-each-ref" &&
              execInput.args.some((arg) => arg.includes("%(worktreepath)"))
              ? execInput.allowNonZeroExit
                ? Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(128),
                    stdout: "",
                    stderr: "fatal: unknown field name: worktreepath\n",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  })
                : Effect.fail(
                    new GitCommandError({
                      operation: execInput.operation,
                      command: "git for-each-ref",
                      cwd: execInput.cwd,
                      detail: "Git command failed.",
                      exitCode: 128,
                    }),
                  )
              : run(execInput);
          },
        });
        expect(
          (yield* oldGit.manager
            .createPullRequest({
              cwd: repoDir,
              headBranch: "feature/idle",
              projectId: ProjectId.make("project-1"),
              title: "Idle",
              body: "Body",
            })
            .pipe(Effect.flip)).message,
        ).toContain("feature/idle is not checked out in any worktree");
        expect(
          (yield* oldGit.manager
            .createPullRequest({
              cwd: repoDir,
              headBranch: "feature/missing",
              projectId: ProjectId.make("project-1"),
              title: "Missing",
              body: "Body",
            })
            .pipe(Effect.flip)).message,
        ).toContain("no local branch feature/missing.");
        yield* oldGit.manager.createPullRequest({
          cwd: repoDir,
          headBranch: "feature/sibling",
          projectId: ProjectId.make("project-1"),
          title: "Old Git Feature",
          body: "Body",
        });
        expect(created(oldGit.providerCalls)).toMatchObject([{ headSelector: "feature/sibling" }]);
        expect(seenLocaleEnvs.length).toBeGreaterThanOrEqual(2);
        expect(seenLocaleEnvs.map((entry) => entry.arg0)).toEqual(
          expect.arrayContaining(["rev-parse", "for-each-ref"]),
        );
        for (const entry of seenLocaleEnvs) {
          expect(entry.env).toMatchObject({ LC_ALL: "C", LANGUAGE: "C" });
        }

        // 3. A non-git task-folder root resolves `headBranch` through the project's trackedFolders.
        const taskRoot = yield* makeTempDir("onicode-git-manager-task-root-");
        const secondRepoDir = yield* makeTempDir("onicode-git-manager-t25-b-");
        yield* initRepo(secondRepoDir);
        const secondRemoteDir = yield* createBareRemote();
        yield* runGit(secondRepoDir, ["remote", "add", "origin", secondRemoteDir]);
        yield* runGit(secondRepoDir, ["push", "-u", "origin", "main"]);
        const secondSiblingDir = NodePath.join(
          yield* makeTempDir("onicode-git-manager-t25-wt2-"),
          "wt2",
        );
        yield* runGit(secondRepoDir, ["worktree", "add", "-b", "feature/only-b", secondSiblingDir]);
        NodeFS.writeFileSync(NodePath.join(secondSiblingDir, "b.txt"), "b\n");
        yield* runGit(secondSiblingDir, ["add", "b.txt"]);
        yield* runGit(secondSiblingDir, ["commit", "-m", "Commit B"]);
        const projectId = ProjectId.make("project-task-folder");
        const createdAt = DateTime.formatIso(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"));
        const taskManager = yield* makeManager({
          providerScenario: { prListSequence: [[], []] },
          seed: Effect.gen(function* () {
            yield* (yield* ProjectStore.ProjectStoreV2).apply({
              sequence: 1,
              eventId: EventId.make("event:task-folder:project"),
              aggregateKind: "project",
              aggregateId: projectId,
              occurredAt: createdAt,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "project.created",
              payload: {
                projectId,
                title: "Task Folder Project",
                workspaceRoot: taskRoot,
                defaultModelSelection: null,
                scripts: [],
                trackedFolders: [
                  { name: "repo-a", path: repoDir },
                  { name: "repo-b", path: secondRepoDir },
                ],
                createdAt,
                updatedAt: createdAt,
              },
            });
          }),
        });
        yield* taskManager.manager.createPullRequest({
          cwd: taskRoot,
          headBranch: "feature/only-b",
          projectId,
          title: "Repo B Feature",
          body: "Body",
        });
        expect(created(taskManager.providerCalls)).toMatchObject([
          { headSelector: "feature/only-b" },
        ]);

        // If two tracked repos both have the same branch checked out, refuse cleanly instead of guessing.
        const sharedA = NodePath.join(yield* makeTempDir("onicode-git-manager-t25-sh-a-"), "wt");
        const sharedB = NodePath.join(yield* makeTempDir("onicode-git-manager-t25-sh-b-"), "wt");
        yield* runGit(repoDir, ["worktree", "add", "-b", "feature/shared", sharedA]);
        yield* runGit(secondRepoDir, ["worktree", "add", "-b", "feature/shared", sharedB]);
        const ambiguousError = yield* taskManager.manager
          .createPullRequest({
            cwd: taskRoot,
            headBranch: "feature/shared",
            projectId,
            title: "Ambiguous",
            body: "Body",
          })
          .pipe(Effect.flip);
        expect(ambiguousError.message).toContain(
          "Multiple repositories in this project have feature/shared checked out",
        );
      }),
  );

  it.effect("createPullRequest opens a pushed branch excluded from the fetch refspec", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(cwd);
      const remote = yield* createBareRemote();
      yield* runGit(cwd, ["remote", "add", "-t", "main", "origin", remote]);
      yield* runGit(cwd, ["push", "-u", "origin", "main"]);
      const branch = "feature/restricted";
      yield* runGit(cwd, ["checkout", "-b", branch]);
      yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Feature"]);
      const open = {
        number: 7,
        title: "Feature",
        url: "https://github.com/aislopware/sample-app/pull/7",
        baseRefName: "main",
        headRefName: branch,
      };
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { prListSequence: [[], [open], [open]] },
      });
      const request = {
        cwd,
        projectId: ProjectId.make("project-1"),
        baseBranch: "main",
        title: "Feature",
        body: "Body",
      };

      expect(yield* manager.createPullRequest(request)).toMatchObject({
        status: "created",
        number: 7,
      });
      expect((yield* runGit(cwd, ["status", "--porcelain=2", "--branch"])).stdout).not.toContain(
        "# branch.ab",
      );
      expect((yield* runGit(cwd, ["ls-remote", "origin", `refs/heads/${branch}`])).stdout).toBe(
        `${(yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim()}	refs/heads/${branch}
`,
      );
      expect(yield* manager.createPullRequest(request)).toMatchObject({
        status: "opened_existing",
        number: 7,
      });
      expect(created(providerCalls)).toMatchObject([{ headSelector: branch }]);
    }),
  );

  it.effect("createPullRequest requires the expected remote ref without an upstream", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(cwd);
      const fetchRemote = yield* createBareRemote();
      const pushRemote = yield* createBareRemote();
      yield* runGit(cwd, ["remote", "add", "-t", "main", "origin", fetchRemote]);
      yield* runGit(cwd, ["push", "-u", "origin", "main"]);
      yield* runGit(cwd, ["remote", "set-url", "--push", "origin", pushRemote]);
      const branch = "feature/restricted";
      const headRef = `refs/heads/${branch}`;
      yield* runGit(cwd, ["checkout", "-b", branch]);
      yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Feature"]);

      const { manager, providerCalls } = yield* makeManager();
      const open = () =>
        manager.createPullRequest({
          cwd,
          projectId: ProjectId.make("project-1"),
          baseBranch: "main",
          title: "Feature",
          body: "Body",
        });

      yield* runGit(cwd, ["push", fetchRemote, `HEAD:refs/heads/nested/${headRef}`]);
      expect(yield* open().pipe(Effect.flip)).toMatchObject({
        cause: { detail: expect.stringContaining("not been pushed") },
      });
      const localHead = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      expect((yield* runGit(cwd, ["ls-remote", pushRemote, headRef])).stdout.trim()).toBe(
        `${localHead}\t${headRef}`,
      );

      yield* runGit(cwd, ["push", fetchRemote, `refs/heads/main:${headRef}`]);
      expect(yield* open().pipe(Effect.flip)).toMatchObject({
        cause: { detail: expect.stringContaining("points to a different commit") },
      });
      expect(created(providerCalls)).toEqual([]);
    }),
  );

  it.effect("createPullRequest pushes the branch before opening its PR", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/unpushed"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
      yield* runGit(repoDir, ["add", "first.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "First commit"]);
      const remoteHead = (branch: string) =>
        runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
          Effect.map((result) => result.stdout.split("\t")[0]),
        );
      const localHead = () =>
        runGit(repoDir, ["rev-parse", "HEAD"]).pipe(Effect.map((result) => result.stdout.trim()));

      // A branch without an upstream is published first.
      const unpublished = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      yield* unpublished.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
      expect(created(unpublished.providerCalls)).toMatchObject([
        { headSelector: "feature/unpushed" },
      ]);

      // Commits made after publishing are pushed too.
      NodeFS.writeFileSync(NodePath.join(repoDir, "late.txt"), "late\n");
      yield* runGit(repoDir, ["add", "late.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Late commit"]);
      const ahead = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      yield* ahead.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
      expect(created(ahead.providerCalls)).toHaveLength(1);

      // A rejected push fails with git's reason and opens nothing; it never forces.
      const otherDir = yield* makeTempDir("onicode-git-manager-other-");
      yield* runGit(otherDir, ["clone", "--branch", "feature/unpushed", remoteDir, "."]);
      yield* runGit(otherDir, ["config", "user.email", "other@example.com"]);
      yield* runGit(otherDir, ["config", "user.name", "Other"]);
      NodeFS.writeFileSync(NodePath.join(otherDir, "theirs.txt"), "theirs\n");
      yield* runGit(otherDir, ["add", "theirs.txt"]);
      yield* runGit(otherDir, ["commit", "-m", "Their commit"]);
      yield* runGit(otherDir, ["push"]);
      const theirHead = yield* remoteHead("feature/unpushed");
      NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
      yield* runGit(repoDir, ["add", "mine.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "My commit"]);
      const rejected = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      const error = yield* Effect.flip(
        rejected.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
        }),
      );
      expect(error.message).toContain("Could not push feature/unpushed");
      expect(error.message).toContain("Pull or rebase, then push again");
      expect(yield* remoteHead("feature/unpushed")).toBe(theirHead);
      expect(created(rejected.providerCalls)).toEqual([]);
      yield* runGit(repoDir, ["fetch", "origin"]);
      yield* runGit(repoDir, ["reset", "--hard", "origin/feature/unpushed"]);

      // A publish whose upstream cannot be recorded says so instead of claiming nothing was pushed.
      yield* runGit(repoDir, ["checkout", "-b", "feature/locked"]);
      const lockPath = NodePath.join(repoDir, ".git", "config.lock");
      NodeFS.writeFileSync(lockPath, "");
      const locked = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      // The upstream write retries on the real clock before giving up.
      const lockedError = yield* Effect.flip(
        TestClock.withLive(
          locked.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
          }),
        ),
      );
      NodeFS.rmSync(lockPath);
      expect(lockedError.message).toContain("could not record it as the branch's upstream");
      expect(yield* remoteHead("feature/locked")).toBe(yield* localHead());
      expect(created(locked.providerCalls)).toEqual([]);
      yield* runGit(repoDir, ["checkout", "feature/unpushed"]);

      const open = {
        number: 7,
        title: "Feature",
        url: "https://github.com/aislopware/sample-app/pull/7",
        baseRefName: "main",
        headRefName: "feature/unpushed",
      };
      // Pushing into an open PR returns it, and status no longer reports the pushed commit.
      NodeFS.writeFileSync(NodePath.join(repoDir, "into-open.txt"), "into open\n");
      yield* runGit(repoDir, ["add", "into-open.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Into open PR"]);
      const existing = yield* makeManager({
        providerScenario: { prListSequence: [[open], [open], [open], [open]] },
      });
      expect((yield* existing.manager.status({ cwd: repoDir })).aheadCount).toBe(1);
      const found = yield* existing.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(found).toMatchObject({ status: "opened_existing", number: 7 });
      expect((yield* existing.manager.status({ cwd: repoDir })).aheadCount).toBe(0);

      // A retry after a failed draft finds the open PR and still drafts it, even where a
      // cached summary still says draft after someone marked it ready on the host.
      const actions: Array<PullRequestActionInput> = [];
      const retried = yield* makeManager({
        providerScenario: { prListSequence: [[open]] },
        pullRequests: {
          summary: (_input, options) =>
            Effect.succeed({ isDraft: options?.bypassCache !== true } as never),
          runAction: (action) => Effect.sync(() => void actions.push(action)),
        },
      });
      yield* retried.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        draft: true,
      });
      expect(actions).toMatchObject([
        { repository: "aislopware/sample-app", number: 7, action: "draft" },
      ]);

      // An open PR into another base is not the one asked for: a new PR opens, the old is untouched.
      // A host without its own probe reads one PR by default, which could hide the match.
      const intoDevelop = {
        ...open,
        number: 8,
        url: "https://github.com/aislopware/sample-app/pull/8",
        baseRefName: "develop",
      };
      const otherBaseActions: Array<PullRequestActionInput> = [];
      const otherBase = yield* makeManager({
        providerScenario: { prListSequence: [[open], [open, intoDevelop]], headBranchProbe: null },
        pullRequests: {
          runAction: (action) => Effect.sync(() => void otherBaseActions.push(action)),
        },
      });
      expect(
        yield* otherBase.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          baseBranch: "develop",
          draft: true,
        }),
      ).toMatchObject({ status: "created", number: 8, baseBranch: "develop" });
      expect(created(otherBase.providerCalls)).toMatchObject([{ baseRefName: "develop" }]);
      expect(otherBase.providerCalls).toContainEqual({
        operation: "listChangeRequests",
        headSelector: "feature/unpushed",
        state: "open",
        limit: 20,
      });
      expect(otherBaseActions).toEqual([]);

      // Azure DevOps accepts full `refs/heads/<branch>` base refs while listing `baseRefName`
      // without the prefix; both existing and post-creation lookups match the normalized branch.
      const azureExisting = yield* makeManager({
        providerScenario: { kind: "azure-devops", prListSequence: [[open, intoDevelop]] },
      });
      expect(
        yield* azureExisting.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          baseBranch: "refs/heads/develop",
        }),
      ).toMatchObject({ status: "opened_existing", number: 8, baseBranch: "develop" });
      expect(created(azureExisting.providerCalls)).toEqual([]);

      const azureCreated = yield* makeManager({
        providerScenario: { kind: "azure-devops", prListSequence: [[open], [open, intoDevelop]] },
      });
      expect(
        yield* azureCreated.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          baseBranch: "refs/heads/develop",
        }),
      ).toMatchObject({
        status: "created",
        number: 8,
        url: intoDevelop.url,
        baseBranch: "develop",
      });

      // A draft of a PR the host does not list yet is still an opened PR, with the reason.
      const unlisted = yield* makeManager({
        providerScenario: { prListSequence: [[], []], createsDraftChangeRequests: false },
      });
      const notListed = yield* unlisted.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        draft: true,
      });
      expect(notListed).toMatchObject({
        status: "created",
        notDrafted: expect.stringContaining("does not list it yet"),
      });
      expect(created(unlisted.providerCalls)).toHaveLength(1);

      // A host with no draft conversion, such as Forgejo, returns the PR it opened and why it
      // is not a draft, instead of failing after the PR exists.
      const noDrafts = yield* makeManager({
        providerScenario: { prListSequence: [[], [open]], createsDraftChangeRequests: false },
        pullRequests: {
          runAction: () =>
            Effect.fail(
              new PullRequestOperationError({
                operation: "runAction",
                detail: "This host cannot draft a change request.",
              }),
            ),
        },
      });
      expect(
        yield* noDrafts.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          draft: true,
        }),
      ).toMatchObject({
        status: "created",
        number: 7,
        url: open.url,
        notDrafted: expect.stringContaining("This host cannot draft a change request."),
      });
      expect(created(noDrafts.providerCalls)).toHaveLength(1);

      // A new PR asked for as a draft is opened as one, never ready first.
      const newActions: Array<PullRequestActionInput> = [];
      const fresh = yield* makeManager({
        providerScenario: { prListSequence: [[], [open]] },
        pullRequests: {
          summary: () => Effect.succeed({ isDraft: false } as never),
          runAction: (action) => Effect.sync(() => void newActions.push(action)),
        },
      });
      yield* fresh.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        draft: true,
      });
      expect(
        fresh.providerCalls.flatMap((call) =>
          call.operation === "createChangeRequest" ? [call.draft] : [],
        ),
      ).toEqual([true]);
      expect(newActions).toEqual([]);

      // A ready PR the host created stands even when a later provider lookup fails.
      const lookupFails = yield* makeManager({
        providerScenario: { prListSequence: [[], [open]] },
        resolveFailsAfterCreate: true,
      });
      const ready = yield* lookupFails.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(ready.status).toBe("created");

      // Labels go on a ready PR too, not only on a draft.
      const labelled: Array<unknown> = [];
      const withLabels = yield* makeManager({
        providerScenario: { prListSequence: [[], [open]] },
        pullRequests: {
          setLabels: (input) => Effect.sync(() => void labelled.push(input)),
        },
      });
      const labelledPr = yield* withLabels.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        labels: ["bug"],
      });
      expect(labelledPr.labelsAdded).toBe(true);
      expect(labelled).toMatchObject([{ number: 7, labels: ["bug"], applied: true }]);

      // A host failure after the push says the branch was pushed, and a retry that none was needed.
      NodeFS.writeFileSync(NodePath.join(repoDir, "limited.txt"), "limited\n");
      yield* runGit(repoDir, ["add", "limited.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Rate limited"]);
      const { service: github } = createFakeSourceControlProvider();
      const limited = yield* makeManager({
        sourceControlProvider: {
          ...github,
          listChangeRequests: (input) =>
            Effect.gen(function* () {
              expect(yield* SourceControlRateLimit.Interactive).toBe(true);
              return yield* new SourceControlProviderFailure({
                provider: github.kind,
                operation: "listChangeRequests",
                cwd: input.cwd,
                detail:
                  "GitHub API rate limit exceeded. Requests resume at 2026-11-30 18:05:00 UTC.",
              });
            }),
        },
      });
      const createLimited = Effect.flip(
        limited.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
        }),
      );
      expect(yield* createLimited).toMatchObject({
        _tag: "GitPullRequestNotOpenedError",
        message:
          "Pushed feature/unpushed to origin/feature/unpushed, but could not open the pull request.",
        cause: { operation: "listChangeRequests" },
      });
      expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
      expect(yield* createLimited).toMatchObject({
        message: "feature/unpushed needed no push, but could not open the pull request.",
      });
    }),
  );

  it.effect(
    "createPullRequest opens a private PR from the companion and never pushes to origin",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const companionDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "sec/fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "fix.txt"), "fix\n");
        yield* runGit(repoDir, ["add", "fix.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fix"]);
        const heads = (remote: string) =>
          runGit(repoDir, ["ls-remote", "--heads", remote]).pipe(
            Effect.map((result) =>
              result.stdout
                .split("\n")
                .flatMap((line) => (line ? [line.split("\t")[1]] : []))
                .toSorted(),
            ),
          );
        const createPrivate = (manager: GitManager.GitManager["Service"]) =>
          manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Fix",
            body: "Body",
            private: true,
          });

        // A host without private pull requests refuses before anything is pushed.
        const unsupported = yield* makeManager({ providerScenario: { prListSequence: [[]] } });
        const refused = yield* Effect.flip(createPrivate(unsupported.manager));
        expect(refused.message).toContain("has no private pull requests");
        expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
        expect(created(unsupported.providerCalls)).toEqual([]);

        const privateRemote = { url: companionDir, repository: "aislopware/sample-app.private" };
        const open = {
          number: 9,
          title: "Fix",
          url: "https://source.tanstack.com/@aislopware/sample-app/pull/9",
          baseRefName: "main",
          headRefName: "sec/fix",
          headRepositoryNameWithOwner: privateRemote.repository,
        };
        const supported = yield* makeManager({
          providerScenario: { privateRemote, prListSequence: [[], [open]] },
        });
        expect(yield* createPrivate(supported.manager)).toMatchObject({
          status: "created",
          number: 9,
        });
        expect(yield* heads(companionDir)).toEqual(["refs/heads/sec/fix"]);
        expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
        // The branch tracks the companion, which is how status finds its pull request.
        expect(
          (yield* runGit(repoDir, [
            "rev-parse",
            "--abbrev-ref",
            "sec/fix@{upstream}",
          ])).stdout.trim(),
        ).toBe("aislopware/sec/fix");
        expect(
          (yield* runGit(repoDir, ["config", "--get", "branch.sec/fix.pushRemote"])).stdout.trim(),
        ).toBe("aislopware");
        expect(
          supported.providerCalls.flatMap((call) =>
            call.operation === "createChangeRequest" ? [call] : [],
          ),
        ).toMatchObject([{ baseRefName: "main", headSelector: "sec/fix", private: true }]);

        // Later commits follow the recorded push remote.
        NodeFS.writeFileSync(NodePath.join(repoDir, "late.txt"), "late\n");
        yield* runGit(repoDir, ["add", "late.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Late"]);
        const again = yield* makeManager({
          providerScenario: { privateRemote, prListSequence: [[open]] },
        });
        expect(yield* createPrivate(again.manager)).toMatchObject({
          status: "opened_existing",
          number: 9,
        });
        const localHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        expect(
          (yield* runGit(repoDir, ["ls-remote", companionDir, "refs/heads/sec/fix"])).stdout,
        ).toContain(localHead);
        expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
        expect(created(again.providerCalls)).toEqual([]);

        // A lookup answered before the create must not hide the pull request the create returns.
        yield* runGit(repoDir, ["checkout", "-b", "sec/two", "main"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "two.txt"), "two\n");
        yield* runGit(repoDir, ["add", "two.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Two"]);
        const two = { ...open, number: 10, headRefName: "sec/two" };
        const warmed = yield* makeManager({
          providerScenario: { privateRemote, prListByHeadSelector: { "sec/two": [two] } },
        });
        const lookup = warmed.manager.branchPullRequest({ cwd: repoDir, branch: "sec/two" });
        expect(yield* lookup).toBeNull();
        expect(yield* createPrivate(warmed.manager)).toMatchObject({ status: "opened_existing" });
        expect(yield* lookup).toMatchObject({ number: 10 });
        yield* runGit(repoDir, ["checkout", "sec/fix"]);

        // So does a create that forgets to ask for private: it never publishes the branch.
        NodeFS.writeFileSync(NodePath.join(repoDir, "later.txt"), "later\n");
        yield* runGit(repoDir, ["add", "later.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Later"]);
        const forgetful = yield* makeManager({
          providerScenario: { privateRemote, prListOtherwise: [open] },
        });
        yield* Effect.exit(
          forgetful.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Fix",
            body: "Body",
          }),
        );
        expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
      }),
  );

  it.effect("createPullRequest pushes to the push remote and never to the base branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      const readOrigin = (branch: string) =>
        runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
          Effect.map((result) => result.stdout),
        );
      const commit = (file: string) =>
        Effect.gen(function* () {
          NodeFS.writeFileSync(NodePath.join(repoDir, file), `${file}\n`);
          yield* runGit(repoDir, ["add", file]);
          yield* runGit(repoDir, ["commit", "-m", file]);
        });
      const createPr = (manager: GitManager.GitManager["Service"], baseBranch?: string) =>
        manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          ...(baseBranch === undefined ? {} : { baseBranch }),
        });

      // Commits on the base branch are never pushed to it.
      yield* commit("on-main.txt");
      const originMain = yield* readOrigin("main");
      const onBase = yield* makeManager({ providerScenario: { prListSequence: [[]] } });
      const error = yield* Effect.flip(createPr(onBase.manager));
      expect(error.message).toContain("main is the base branch");
      expect(yield* readOrigin("main")).toBe(originMain);
      expect(created(onBase.providerCalls)).toEqual([]);
      yield* runGit(repoDir, ["reset", "--hard", "origin/main"]);

      // The base asked for is the one guarded: release onto itself is refused before a push.
      yield* runGit(repoDir, ["checkout", "-b", "release"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "release"]);
      yield* commit("on-release.txt");
      const originRelease = yield* readOrigin("release");
      const onRelease = yield* makeManager({ providerScenario: { prListSequence: [[]] } });
      const releaseError = yield* Effect.flip(createPr(onRelease.manager, "release"));
      expect(releaseError.message).toContain("release is the base branch");
      expect(yield* readOrigin("release")).toBe(originRelease);
      expect(created(onRelease.providerCalls)).toEqual([]);

      // And main onto develop is a PR like any other.
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* commit("for-develop.txt");
      const toDevelop = yield* makeManager();
      expect((yield* createPr(toDevelop.manager, "develop")).status).toBe("created");
      expect(created(toDevelop.providerCalls)).toMatchObject([{ baseRefName: "develop" }]);

      // A push to a separate push remote leaves the upstream behind, and still opens the PR.
      yield* runGit(repoDir, ["checkout", "-b", "topic"]);
      yield* commit("topic.txt");
      yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
      yield* commit("late.txt");
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:aislopware/sample-app.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:octocat/sample-app.git",
        forkDir,
      );
      yield* runGit(repoDir, ["config", "remote.pushDefault", "fork"]);
      const viaFork = yield* makeManager();
      const result = yield* createPr(viaFork.manager);
      expect(result.status).toBe("created");
      expect(
        yield* runGit(forkDir, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
      ).toMatchObject({ stdout: "late.txt\n" });
      expect(created(viaFork.providerCalls)).toEqual([
        { baseRefName: "main", headSelector: "octocat:topic" },
      ]);
    }),
  );

  it.effect("generates PR content from the created worktree's selected remote base", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const upstreamDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["remote", "add", "upstream", upstreamDir]);
      yield* runGit(repoDir, ["checkout", "-b", "fork-release"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork.txt"), "fork-only work\n");
      NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".github/pull_request_template.md"),
        "Fork template",
      );
      yield* runGit(repoDir, ["add", "."]);
      yield* runGit(repoDir, ["commit", "-m", "Fork release commit"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/release"]);
      yield* runGit(repoDir, ["checkout", "-b", "stable", "main"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "upstream.txt"), "upstream-only work\n");
      NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".github/pull_request_template.md"),
        "Upstream template",
      );
      yield* runGit(repoDir, ["add", "."]);
      yield* runGit(repoDir, ["commit", "-m", "Upstream release commit"]);
      yield* runGit(repoDir, ["push", "-u", "upstream", "stable:release"]);
      yield* runGit(repoDir, ["branch", "upstream/release", "fork-release"]);

      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fetched = yield* driver.fetchWorktreeBaseCommit({ cwd: repoDir, refName: "stable" });
      expect(fetched).not.toBeNull();
      const worktreePath = NodePath.join(yield* makeTempDir("onicode-git-worktrees-"), "feature");
      yield* driver.createWorktree({
        cwd: repoDir,
        path: worktreePath,
        refName: fetched!.commitSha,
        newRefName: "feature/from-upstream",
        baseRefName: `refs/remotes/${fetched!.remoteRefName}`,
      });
      NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "feature work\n");
      yield* runGit(worktreePath, ["add", "feature.txt"]);
      yield* runGit(worktreePath, ["commit", "-m", "Feature commit"]);
      yield* runGit(worktreePath, ["push", "-u", "origin", "feature/from-upstream"]);

      const generatedInputs: TextGeneration.PrContentGenerationInput[] = [];
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { prListSequence: [[], []] },
        textGeneration: {
          generatePrContent: (input) => {
            generatedInputs.push(input);
            return Effect.succeed({ title: "Feature PR", body: "Feature body" });
          },
        },
      });
      const result = yield* runStackedAction(manager, { cwd: worktreePath, action: "create_pr" });

      expect(result.pr.status).toBe("created");
      expect(generatedInputs).toHaveLength(1);
      const generated = generatedInputs[0]!;
      expect.soft(generated.commitSummary).toContain("Feature commit");
      expect.soft(generated.commitSummary).not.toContain("Upstream release commit");
      expect.soft(generated.commitSummary).not.toContain("Fork release commit");
      expect.soft(generated.diffSummary).toContain("feature.txt");
      expect.soft(generated.diffSummary).not.toContain("upstream.txt");
      expect.soft(generated.diffSummary).not.toContain("fork.txt");
      expect.soft(generated.diffPatch).toContain("+feature work");
      expect.soft(generated.diffPatch).not.toContain("upstream-only work");
      expect.soft(generated.diffPatch).not.toContain("fork-only work");
      expect.soft(generated.changeRequestTemplate).toBe("Upstream template");
      expect(
        created(providerCalls).some(
          (call) => call.baseRefName === "release" && call.headSelector === "feature/from-upstream",
        ),
      ).toBe(true);
    }),
  );

  it.effect(
    "preserves a local worktree PR base that shadows a remote ref, including legacy bases",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const upstreamDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["remote", "add", "upstream", upstreamDir]);
        yield* runGit(repoDir, ["checkout", "-b", "release"]);
        NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
        NodeFS.writeFileSync(NodePath.join(repoDir, "remote.txt"), "remote-only work\n");
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".github/pull_request_template.md"),
          "Remote release template",
        );
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", "Remote release commit"]);
        yield* runGit(repoDir, ["push", "upstream", "release"]);

        yield* runGit(repoDir, ["checkout", "-b", "upstream/release", "main"]);
        NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
        NodeFS.writeFileSync(NodePath.join(repoDir, "local.txt"), "local-base work\n");
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".github/pull_request_template.md"),
          "Local branch template",
        );
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", "Local base commit"]);
        yield* runGit(repoDir, ["push", "upstream", "refs/heads/upstream/release"]);
        yield* runGit(repoDir, ["push", "origin", "refs/heads/upstream/release"]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = NodePath.join(yield* makeTempDir("onicode-git-worktrees-"), "feature");
        yield* driver.createWorktree({
          cwd: repoDir,
          path: worktreePath,
          refName: "refs/heads/upstream/release",
          newRefName: "feature/from-local",
          baseRefName: "refs/heads/upstream/release",
        });
        NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "feature work\n");
        yield* runGit(worktreePath, ["add", "feature.txt"]);
        yield* runGit(worktreePath, ["commit", "-m", "Feature commit"]);
        yield* runGit(worktreePath, ["push", "-u", "origin", "feature/from-local"]);

        const generatedInputs: TextGeneration.PrContentGenerationInput[] = [];
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: { prListSequence: [[], [], [], []] },
          textGeneration: {
            generatePrContent: (input) => {
              generatedInputs.push(input);
              return Effect.succeed({ title: "Feature PR", body: "Feature body" });
            },
          },
        });
        const result = yield* runStackedAction(manager, { cwd: worktreePath, action: "create_pr" });
        expect(result.pr.status).toBe("created");

        // A branch created outside Onicode has only gh's legacy short base setting.
        yield* runGit(worktreePath, ["checkout", "-b", "feature/legacy-local-base"]);
        yield* runGit(worktreePath, [
          "config",
          "branch.feature/legacy-local-base.gh-merge-base",
          "upstream/release",
        ]);
        yield* runGit(worktreePath, ["push", "-u", "origin", "feature/legacy-local-base"]);
        const legacyResult = yield* runStackedAction(manager, {
          cwd: worktreePath,
          action: "create_pr",
        });
        expect(legacyResult.pr.status).toBe("created");
        expect(generatedInputs).toHaveLength(2);
        for (const generated of generatedInputs) {
          expect.soft(generated.baseBranch).toBe("upstream/release");
          expect.soft(generated.commitSummary.trim()).toMatch(/^[a-f0-9]+ Feature commit$/);
          expect.soft(generated.diffSummary).toContain("feature.txt");
          expect.soft(generated.diffSummary).toContain("1 file changed, 1 insertion(+)");
          expect.soft(generated.diffPatch).toContain("+feature work");
          expect.soft(generated.diffPatch).not.toContain("local-base work");
          expect.soft(generated.diffPatch).not.toContain("remote-only work");
          expect.soft(generated.diffPatch).not.toContain("pull_request_template.md");
          expect.soft(generated.changeRequestTemplate).toBe("Local branch template");
        }
        expect.soft(created(providerCalls)).toEqual([
          { baseRefName: "upstream/release", headSelector: "feature/from-local" },
          { baseRefName: "upstream/release", headSelector: "feature/legacy-local-base" },
        ]);
      }),
  );

  it.effect.each(["main", "release/1.2"])(
    "generates PR content from branch changes when the remote base advances (%s)",
    (baseBranch) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", baseBranch]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", baseBranch]);
        yield* runGit(remoteDir, [
          "--git-dir=.",
          "symbolic-ref",
          "HEAD",
          `refs/heads/${baseBranch}`,
        ]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = NodePath.join(yield* makeTempDir("onicode-git-worktrees-"), "feature");
        yield* driver.createWorktree({
          cwd: repoDir,
          path: worktreePath,
          refName: baseBranch,
          newRefName: "feature/remote-base",
          baseRefName: baseBranch,
        });
        NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "feature\n");
        yield* runGit(worktreePath, ["add", "feature.txt"]);
        yield* runGit(worktreePath, ["commit", "-m", "Feature commit"]);

        const peerDir = yield* makeTempDir("onicode-git-peer-");
        yield* runGit(peerDir, ["clone", remoteDir, "."]);
        yield* runGit(peerDir, ["config", "user.email", "peer@example.com"]);
        yield* runGit(peerDir, ["config", "user.name", "Peer User"]);
        NodeFS.writeFileSync(NodePath.join(peerDir, "remote.txt"), "remote\n");
        NodeFS.mkdirSync(NodePath.join(peerDir, ".github"));
        NodeFS.writeFileSync(
          NodePath.join(peerDir, ".github/pull_request_template.md"),
          "Updated main template",
        );
        yield* runGit(peerDir, ["add", "."]);
        yield* runGit(peerDir, ["commit", "-m", "Remote base commit"]);
        yield* runGit(peerDir, ["push", "origin", baseBranch]);

        NodeFS.writeFileSync(NodePath.join(peerDir, "later-main.txt"), "unrelated\n");
        yield* runGit(peerDir, ["add", "later-main.txt"]);
        yield* runGit(peerDir, ["commit", "-m", "Later main commit"]);
        yield* runGit(peerDir, ["push", "origin", baseBranch]);
        yield* runGit(worktreePath, ["fetch", "origin"]);
        yield* runGit(worktreePath, ["rebase", `origin/${baseBranch}`]);

        const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        expect.soft(changes.files).toEqual([
          {
            path: "feature.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        yield* runGit(worktreePath, ["push", "-u", "origin", "feature/remote-base"]);

        const generatedInputs: TextGeneration.PrContentGenerationInput[] = [];
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListSequence: [[], []],
          },
          textGeneration: {
            generatePrContent: (input) => {
              generatedInputs.push(input);
              return Effect.succeed({ title: "Feature PR", body: "Feature body" });
            },
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: worktreePath,
          action: "create_pr",
        });

        expect(result.pr.status).toBe("created");
        expect(generatedInputs).toHaveLength(1);
        const generated = generatedInputs[0]!;
        expect.soft(generated.baseBranch).toBe(baseBranch);
        expect.soft(generated.commitSummary.trim()).toMatch(/^[a-f0-9]+ Feature commit$/);
        expect.soft(generated.diffSummary).toContain("feature.txt");
        expect.soft(generated.diffSummary).toContain("1 file changed, 1 insertion(+)");
        expect.soft(generated.diffPatch).toContain("+feature");
        expect.soft(generated.diffPatch).not.toContain("remote.txt");
        expect.soft(generated.diffPatch).not.toContain("later-main.txt");
        expect.soft(generated.diffPatch).not.toContain("pull_request_template.md");
        expect.soft(generated.changeRequestTemplate).toBe("Updated main template");
        expect(
          created(providerCalls).some(
            (call) =>
              call.baseRefName === baseBranch && call.headSelector === "feature/remote-base",
          ),
        ).toBe(true);
      }),
  );

  it.effect(
    "creates a new PR instead of reusing an unrelated fork PR with the same head branch",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/no-fork-match"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "changes.txt"), "change\n");
        yield* runGit(repoDir, ["add", "changes.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/no-fork-match"]);

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListSequence: [
              [
                {
                  number: 1661,
                  title: "Fork PR with same branch name",
                  url: "https://github.com/aislopware/onicode/pull/1661",
                  baseRefName: "main",
                  headRefName: "feature/no-fork-match",
                  state: "open",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "lnieuwenhuis/onicode",
                  headRepositoryOwnerLogin: "lnieuwenhuis",
                },
              ],
              [
                {
                  number: 188,
                  title: "Add stacked git actions",
                  url: "https://github.com/aislopware/sample-app/pull/188",
                  baseRefName: "main",
                  headRefName: "feature/no-fork-match",
                  state: "open",
                  isCrossRepository: false,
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
        expect(result.pr.number).toBe(188);
        expect(result.toast).toEqual({
          title: "Created PR #188",
          description: "Add stacked git actions",
          cta: {
            kind: "open_pr",
            label: "View PR",
            url: "https://github.com/aislopware/sample-app/pull/188",
          },
        });
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "main" && call.headSelector === "feature/no-fork-match",
          ),
        ).toBe(true);
      }),
  );

  it.effect.each(["github", "gitlab", "bitbucket"] as const)(
    "creates fork requests with provider-specific source identity (%s)",
    (kind) =>
      Effect.gen(function* () {
        const sourceRepository =
          kind === "gitlab" ? "octocat/subgroup/renamed-fork" : "octocat/renamed-fork";
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        // A lone remote would be treated as the base repository.
        yield* runGit(repoDir, [
          "remote",
          "add",
          "origin",
          `git@${kind}.com:aislopware/sample-app.git`,
        ]);
        yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "changes.txt"), "change\n");
        yield* runGit(repoDir, ["add", "changes.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
        yield* runGit(repoDir, ["checkout", "-b", "onicode/pr-91/statemachine"]);
        yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "fork-seed",
          `git@${kind}.com:${sourceRepository}.git`,
          forkDir,
        );

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            kind,
            prListSequenceByHeadSelector: {
              statemachine: [
                [],
                [
                  {
                    number: 188,
                    title: "Add stacked git actions",
                    url: "https://github.com/aislopware/sample-app/pull/188",
                    baseRefName: "main",
                    headRefName: "statemachine",
                    state: "open",
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: sourceRepository,
                    headRepositoryOwnerLogin: "octocat",
                  },
                ],
              ],
            },
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("created");
        expect(result.pr.number).toBe(188);
        expect(
          providerCalls.find((call) => call.operation === "createChangeRequest"),
        ).toMatchObject({
          source:
            kind === "gitlab"
              ? { repository: sourceRepository, refName: "statemachine" }
              : undefined,
        });
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "main" && call.headSelector === "octocat:statemachine",
          ),
        ).toBe(true);
        expect(
          created(providerCalls).some(
            (call) =>
              call.baseRefName === "statemachine" && call.headSelector === "octocat:statemachine",
          ),
        ).toBe(false);
      }),
  );

  it.effect("creates a fork PR from origin into the upstream remote the provider targets", () =>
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
      yield* runGit(repoDir, ["config", "remote.upstream.gh-resolved", "base"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/fork-only"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork-only.txt"), "fork only\n");
      yield* runGit(repoDir, ["add", "fork-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Fork-only commit"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/fork-only"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:octocat/sample-app.git",
        forkDir,
      );

      const { service, calls } = createFakeSourceControlProvider({ prListSequence: [[], []] });
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...service,
          createsChangeRequestsIn: ({ repository }) =>
            Effect.succeed(repository === "aislopware/sample-app"),
        },
      });
      const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

      expect(result.pr.status).toBe("created");
      expect(created(calls)).toEqual([
        { baseRefName: "main", headSelector: "octocat:feature/fork-only" },
      ]);
    }),
  );

  it.effect("commit_push_pr publishes the default branch to the push remote's fork", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["push", "fork", "main"]);
      yield* runGit(repoDir, ["config", "remote.pushDefault", "fork"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:aislopware/sample-app.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:octocat/sample-app.git",
        forkDir,
      );
      const readOriginMain = runGit(repoDir, ["ls-remote", "origin", "refs/heads/main"]).pipe(
        Effect.map((output) => output.stdout),
      );
      const originBefore = yield* readOriginMain;
      NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          defaultBranch: "main",
          prListSequenceByHeadSelector: {
            "octocat:main": [
              [],
              [
                {
                  number: 189,
                  title: "Contribute from main",
                  url: "https://github.com/aislopware/sample-app/pull/189",
                  baseRefName: "main",
                  headRefName: "main",
                  state: "open",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "octocat/sample-app",
                  headRepositoryOwnerLogin: "octocat",
                },
              ],
            ],
          },
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      });

      expect(result.pr.status).toBe("created");
      expect(yield* readOriginMain).toBe(originBefore);
      expect(
        created(providerCalls).some(
          (call) => call.baseRefName === "main" && call.headSelector === "octocat:main",
        ),
      ).toBe(true);
    }),
  );

  it.effect(
    "create_pr publishes to the push remote when the tracked upstream already has HEAD",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
        yield* runGit(repoDir, ["checkout", "-b", "topic"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "changes.txt"), "change\n");
        yield* runGit(repoDir, ["add", "changes.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Topic change"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:aislopware/sample-app.git",
          originDir,
        );
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "fork",
          "git@github.com:octocat/sample-app.git",
          forkDir,
        );
        yield* runGit(repoDir, ["config", "remote.pushDefault", "fork"]);

        const { manager, providerCalls } = yield* makeManager();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "create_pr",
        });

        expect(result.push).toMatchObject({ status: "pushed", upstreamBranch: "fork/topic" });
        expect(result.pr.status).toBe("created");
        expect(
          yield* runGit(forkDir, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
        ).toMatchObject({
          stdout: "Topic change\n",
        });
        expect(created(providerCalls)).toEqual([
          { baseRefName: "main", headSelector: "octocat:topic" },
        ]);
        expect(yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).toMatchObject({
          stdout: "origin/topic\n",
        });
      }),
  );

  it.effect("commit_push_pr opens a PR from a branch whose pushRemote is a fork", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "topic"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:aislopware/sample-app.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:octocat/sample-app.git",
        forkDir,
      );
      // The branch keeps tracking origin/topic while its commits go to the fork.
      yield* runGit(repoDir, ["config", "branch.topic.pushRemote", "fork"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork-change.txt"), "change\n");

      const { manager, providerCalls } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      });

      expect(result.push).toMatchObject({ status: "pushed", upstreamBranch: "fork/topic" });
      expect(result.pr.status).toBe("created");
      expect(created(providerCalls)).toEqual([
        { baseRefName: "main", headSelector: "octocat:topic" },
      ]);
    }),
  );

  it.effect("createPullRequest opens a PR from a fork push remote that holds HEAD", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "topic"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:aislopware/sample-app.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:octocat/sample-app.git",
        forkDir,
      );
      yield* runGit(repoDir, ["config", "branch.topic.pushRemote", "fork"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork-change.txt"), "change\n");
      yield* runGit(repoDir, ["add", "fork-change.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Fork change"]);
      // The commit reaches the fork; the tracked origin/topic stays behind. A fork with no
      // fetch refspec gets no fork/topic ref to check against.
      yield* runGit(repoDir, ["config", "--unset-all", "remote.fork.fetch"]);
      yield* runGit(repoDir, ["push", "fork", "topic"]);
      const { manager, providerCalls } = yield* makeManager();

      const result = yield* manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Fork change",
        body: "Body",
      });

      expect(result.status).toBe("created");
      expect(created(providerCalls)).toEqual([
        { baseRefName: "main", headSelector: "octocat:topic" },
      ]);
    }),
  );

  it.effect("a PR to a fork refuses when HEAD moved past what the fork received", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "topic"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:aislopware/sample-app.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:octocat/sample-app.git",
        forkDir,
      );
      yield* runGit(repoDir, ["config", "branch.topic.pushRemote", "fork"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork-change.txt"), "change\n");
      const gate = { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { prListGate: gate },
      });

      const action = yield* Effect.forkChild(
        Effect.flip(runStackedAction(manager, { cwd: repoDir, action: "commit_push_pr" })),
      );
      // Another commit lands after the push to the fork and before the PR opens.
      yield* Deferred.await(gate.started);
      NodeFS.writeFileSync(NodePath.join(repoDir, "late.txt"), "late\n");
      yield* runGit(repoDir, ["add", "late.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Late commit"]);
      yield* Deferred.succeed(gate.release, undefined);

      expect((yield* Fiber.join(action)).message).toContain("not pushed to fork");
      expect(created(providerCalls)).toEqual([]);
    }),
  );

  it.effect("rejects push/pr actions from detached HEAD", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "--detach", "HEAD"]);

      const { manager } = yield* makeManager();
      const errorMessage = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
      expect(errorMessage).toContain("detached HEAD");
    }),
  );

  it.effect.each([
    { mode: "local", repositoryType: "same repo" },
    { mode: "local", repositoryType: "fork" },
    { mode: "worktree", repositoryType: "same repo" },
    { mode: "worktree", repositoryType: "fork" },
  ] as const)(
    "checks out same-named repositories on the pull request host ($mode, $repositoryType)",
    ({ mode, repositoryType }) =>
      Effect.gen(function* () {
        const isCrossRepository = repositoryType === "fork";
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        // The checkout is on github.com, which also has a same-named repository,
        // and the pull request is on another host. Clone lookups that fall back
        // to the checkout's host find the github.com repository.
        const enterpriseRemote = yield* createBareRemote();
        const defaultHostRemote = yield* createBareRemote();
        const host = "github.enterprise.test";
        const repository = isCrossRepository ? "fork/repo" : "owner/base";
        const cloneUrl = `https://${host}/${repository}.git`;
        yield* runGit(repoDir, ["remote", "add", "origin", defaultHostRemote]);
        yield* runGit(repoDir, ["push", "origin", "main", "main:feature/host"]);
        yield* runGit(repoDir, ["push", enterpriseRemote, "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/host"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "host.txt"), "enterprise head\n");
        yield* runGit(repoDir, ["add", "host.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Enterprise head"]);
        const expectedHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["push", enterpriseRemote, "feature/host"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        if (mode === "worktree") {
          yield* runGit(repoDir, ["branch", "-D", "feature/host"]);
        }
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "https://github.com/owner/base.git",
          defaultHostRemote,
        );
        yield* runGit(repoDir, ["config", `url.${enterpriseRemote}.insteadOf`, cloneUrl]);
        const defaultCloneUrl = `https://github.com/${repository}.git`;
        yield* runGit(repoDir, [
          "config",
          "--add",
          `url.${defaultHostRemote}.insteadOf`,
          defaultCloneUrl,
        ]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 42,
              title: "Enterprise head",
              url: `https://${host}/owner/base/pull/42`,
              baseRefName: "main",
              headRefName: "feature/host",
              state: "open",
              isCrossRepository,
              headRepositoryNameWithOwner: repository,
              headRepositoryOwnerLogin: isCrossRepository ? "fork" : "owner",
            },
            repositoryCloneUrls: {
              [repository]: { url: defaultCloneUrl, sshUrl: defaultCloneUrl },
              [`${host}/${repository}`]: { url: cloneUrl, sshUrl: cloneUrl },
            },
          },
        });
        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "42",
          mode,
        });
        const checkoutDir = result.worktreePath ?? repoDir;
        const upstreamRemote = (yield* runGit(checkoutDir, [
          "config",
          `branch.${result.branch}.remote`,
        ])).stdout.trim();
        const upstreamUrl = (yield* runGit(checkoutDir, [
          "config",
          `remote.${upstreamRemote}.url`,
        ])).stdout.trim();
        const head = (yield* runGit(checkoutDir, ["rev-parse", "HEAD"])).stdout.trim();
        expect({ upstreamUrl, head }).toEqual({ upstreamUrl: cloneUrl, head: expectedHead });
        expect(NodeFS.readFileSync(NodePath.join(checkoutDir, "host.txt"), "utf8")).toBe(
          "enterprise head\n",
        );
      }),
  );

  it.effect("reads a TanStack Source pull request URL with Source in a GitHub checkout", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const url = "https://source.tanstack.com/@aislopware/onicode/pull/49038";
      const source = createFakeSourceControlProvider({
        kind: "tanstack-source",
        pullRequest: {
          number: 49038,
          title: "Private fix",
          url,
          baseRefName: "main",
          headRefName: "onicode/fix",
          state: "open",
        },
      });
      const { manager, providerCalls } = yield* makeManager({
        providersByKind: { "tanstack-source": source.service },
      });
      const { pullRequest } = yield* manager.resolvePullRequest({ cwd: repoDir, reference: url });
      expect(pullRequest.url).toBe(url);
      expect(source.calls.map((call) => call.operation)).toContain("getChangeRequest");
      expect(providerCalls).toEqual([]);
    }),
  );

  it.effect(
    "finds a branch's TanStack Source PR when it tracks a Source remote in a GitHub checkout",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const companionDir = yield* createBareRemote();
        const companionUrl = "https://source.tanstack.com/@aislopware/onicode.private.git";
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "https://github.com/aislopware/onicode.git",
          originDir,
        );
        yield* runGit(repoDir, ["push", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "aislopware",
          companionUrl,
          companionDir,
        );
        yield* runGit(repoDir, [
          "config",
          "remote.aislopware.fetch",
          "+refs/heads/*:refs/remotes/aislopware/*",
        ]);
        yield* runGit(repoDir, ["checkout", "-b", "onicode/private-fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "private.txt"), "private\n");
        yield* runGit(repoDir, ["add", "private.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Private fix"]);
        yield* runGit(repoDir, ["push", "-u", "aislopware", "onicode/private-fix"]);
        const url = "https://source.tanstack.com/@aislopware/onicode/pull/42";
        const source = createFakeSourceControlProvider({
          kind: "tanstack-source",
          prListOtherwise: [
            {
              number: 42,
              title: "Private fix",
              url,
              baseRefName: "main",
              headRefName: "onicode/private-fix",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "aislopware/onicode.private",
              headRepositoryOwnerLogin: "aislopware",
            },
          ],
        });
        const { manager, providerCalls } = yield* makeManager({
          providersByKind: {
            "tanstack-source": {
              ...source.service,
              // Source spells the owner `@owner` in its URLs; its provider reads past that.
              repositoryNameFromRemoteUrl: (remoteUrl) =>
                remoteUrl === companionUrl ? "aislopware/onicode.private" : null,
            },
          },
        });
        const remote = yield* manager.remoteStatus({ cwd: repoDir });
        expect(remote?.pr).toMatchObject({ number: 42, url });
        expect(providerCalls.some((call) => call.operation === "listChangeRequests")).toBe(false);
      }),
  );

  it.effect.each([
    { mode: "local", url: "malformed pull request URL" },
    { mode: "worktree", url: "malformed pull request URL" },
    { mode: "local", url: "file:///owner/base/pull/42" },
    { mode: "worktree", url: "file:///owner/base/pull/42" },
  ] as const)(
    "checks out pull requests with hostless URLs using the default host ($mode, $url)",
    ({ mode, url }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("onicode-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        const cloneUrl = "https://github.com/fork/repo.git";
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/malformed-url"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "fork.txt"), "fork head\n");
        yield* runGit(repoDir, ["add", "fork.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fork head"]);
        const expectedHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["push", forkDir, "feature/malformed-url"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        if (mode === "worktree") {
          yield* runGit(repoDir, ["branch", "-D", "feature/malformed-url"]);
        }
        yield* runGit(repoDir, ["config", `url.${forkDir}.insteadOf`, cloneUrl]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 42,
              title: "Fork head",
              url,
              baseRefName: "main",
              headRefName: "feature/malformed-url",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "fork/repo",
              headRepositoryOwnerLogin: "fork",
            },
            repositoryCloneUrls: {
              "fork/repo": { url: cloneUrl, sshUrl: cloneUrl },
            },
          },
        });
        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "42",
          mode,
        });
        const checkoutDir = result.worktreePath ?? repoDir;
        const upstreamRemote = (yield* runGit(checkoutDir, [
          "config",
          `branch.${result.branch}.remote`,
        ])).stdout.trim();
        const upstreamUrl = (yield* runGit(checkoutDir, [
          "config",
          `remote.${upstreamRemote}.url`,
        ])).stdout.trim();
        const head = (yield* runGit(checkoutDir, ["rev-parse", "HEAD"])).stdout.trim();
        expect({ upstreamUrl, head }).toEqual({ upstreamUrl: cloneUrl, head: expectedHead });
        expect(NodeFS.readFileSync(NodePath.join(checkoutDir, "fork.txt"), "utf8")).toBe(
          "fork head\n",
        );
      }),
  );

  // regression: a Source PR synced from a fork names its head only by Source's pull ref, and the
  // same number on a GitHub checkout's origin is an unrelated pull request
  it.effect("fetches a Source pull ref head from Source in a GitHub checkout's worktree", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("onicode-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const sourceDir = yield* createBareRemote();
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "https://github.com/acme/web.git",
        originDir,
      );
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "github-pr-42"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "github.txt"), "unrelated\n");
      yield* runGit(repoDir, ["add", "github.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Unrelated GitHub PR"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/42/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "source-pr-42"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "source.txt"), "source head\n");
      yield* runGit(repoDir, ["add", "source.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Source PR head"]);
      const expectedHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const sourceUrl = "https://source.tanstack.com/@acme/web.git";
      yield* runGit(repoDir, ["config", `url.${sourceDir}.insteadOf`, sourceUrl]);
      yield* runGit(repoDir, ["push", sourceUrl, "HEAD:refs/pull/42/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "github-pr-42", "source-pr-42"]);

      const url = "https://source.tanstack.com/@acme/web/pull/42";
      const source = createFakeSourceControlProvider({
        kind: "tanstack-source",
        pullRequest: {
          number: 42,
          title: "Synced fork PR",
          url,
          baseRefName: "main",
          headRefName: "refs/pull/42/head",
          state: "open",
          isCrossRepository: true,
          headRepositoryNameWithOwner: "fork/web",
          headRepositoryOwnerLogin: "fork",
        },
        repositoryCloneUrls: {
          "source.tanstack.com/acme/web": { url: sourceUrl, sshUrl: sourceUrl },
          "source.tanstack.com/fork/web": { url: sourceUrl, sshUrl: sourceUrl },
        },
      });
      const { manager } = yield* makeManager({
        providersByKind: { "tanstack-source": source.service },
      });
      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: url,
        mode: "worktree",
      });
      const head = (yield* runGit(result.worktreePath ?? repoDir, [
        "rev-parse",
        "HEAD",
      ])).stdout.trim();
      expect(head).toBe(expectedHead);
    }),
  );
});
