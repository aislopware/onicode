// oxlint-disable effecttsgo/node-builtin-import -- realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@onicode/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import { afterAll } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { symlinksSupported } from "@onicode/shared/testing/symlinks";
import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { unsetInheritedRepositoryEnv } from "./VcsProcess.ts";
import {
  layerServerConfig,
  layerTest,
  makeNonRepositoryHandle,
  makeSuccessfulHandle,
  makeDriverReleasingLock,
  makeTmpDir,
  writeTextFile,
  git,
  gitHasReftable,
  initRepoWithCommit,
  commitInitialRepo,
  cleanupRepoTemplate,
} from "./GitVcsDriverCore.testkit.ts";

afterAll(cleanupRepoTemplate);

it.layer(layerTest)("GitVcsDriver core integration - remotes and commits", (it) => {
  describe("remote operations", () => {
    it.effect.each([
      {
        configuration: "ordinary",
        fetchRefspecs: ["+refs/heads/*:refs/remotes/origin/*"],
        addsMapping: false,
      },
      {
        configuration: "restricted",
        fetchRefspecs: [
          "+refs/heads/main:refs/remotes/origin/main",
          "+refs/heads/team/*:refs/remotes/origin/team/*",
          "+refs/heads/release/release-*:refs/remotes/origin/release/release-*",
        ],
        addsMapping: true,
      },
    ])(
      "sets a fetched branch's upstream with $configuration fetch configuration",
      ({ fetchRefspecs, addsMapping }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["config", "--unset-all", "remote.origin.fetch"]);
          for (const refspec of fetchRefspecs) {
            yield* git(cwd, ["config", "--add", "remote.origin.fetch", refspec]);
          }
          const remoteBranch = "feature/example-change";
          const branch = "review/example-change";
          const mapping = `+refs/heads/${remoteBranch}*:refs/remotes/origin/${remoteBranch}*`;
          yield* git(cwd, [
            "push",
            remote,
            "HEAD:refs/heads/main",
            `HEAD:refs/heads/${remoteBranch}`,
          ]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.fetchRemoteTrackingBranch({ cwd, remoteName: "origin", remoteBranch });
          yield* git(cwd, ["checkout", "--no-track", "-b", branch, `origin/${remoteBranch}`]);

          const input = { cwd, branch, remoteName: "origin", remoteBranch };
          yield* driver.setBranchUpstream(input);
          yield* driver.setBranchUpstream(input);

          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]),
            `origin/${remoteBranch}`,
          );
          assert.equal(yield* git(cwd, ["config", `branch.${branch}.remote`]), "origin");
          assert.equal(
            yield* git(cwd, ["config", `branch.${branch}.merge`]),
            `refs/heads/${remoteBranch}`,
          );
          assert.deepEqual(
            (yield* git(cwd, ["config", "--get-all", "remote.origin.fetch"])).split("\n"),
            addsMapping ? [...fetchRefspecs, mapping] : fetchRefspecs,
          );
          // A merged PR's head is deleted; later fetches of the remote must keep working.
          yield* git(remote, ["--git-dir", remote, "branch", "-D", remoteBranch]);
          yield* git(cwd, ["fetch", "origin"]);
        }),
    );

    it.effect.each(["ordinary", "restricted"] as const)(
      "retries upstream configuration with a config lock and %s fetch mappings",
      (configuration) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
          if (configuration === "restricted") {
            yield* git(cwd, [
              "config",
              "remote.origin.fetch",
              `+refs/heads/${initialBranch}:refs/remotes/origin/${initialBranch}`,
            ]);
          }
          yield* git(cwd, ["branch", "review/pr-head"]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/pr-head", "HEAD"]);
          const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
          yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
          const { driver, failures } = yield* makeDriverReleasingLock(
            configuration === "restricted"
              ? (args) => args[0] === "config" && args[1] === "--add"
              : (args) => args.includes("--set-upstream-to"),
            lockPath,
          );

          yield* TestClock.withLive(
            driver.setBranchUpstream({
              cwd,
              branch: "review/pr-head",
              remoteName: "origin",
              remoteBranch: "pr-head",
            }),
          );

          assert.equal(yield* Ref.get(failures), 1);
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "review/pr-head@{upstream}"]),
            "origin/pr-head",
          );
        }),
    );

    it.effect("ensureRemote reuses a partial clone remote and avoids its name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "https://github.com/aislopware/onicode.git"]);
        yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
        yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const reused = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: "git@github.com:aislopware/onicode.git",
        });
        assert.equal(reused, "origin");
        const added = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: "https://github.com/another-owner/onicode.git",
        });
        assert.equal(added, "origin-1");
      }),
    );

    it.effect.each(["team\u00a0remote", "\u00a0"])(
      "ensureRemote reuses a remote whose name contains Unicode whitespace (%j)",
      (remoteName) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const url = "https://github.com/example/repository.git";
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["remote", "add", remoteName, url]);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          assert.equal(yield* driver.ensureRemote({ cwd, preferredName: "fork", url }), remoteName);
          assert.equal(
            yield* git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"]),
            `remote.${remoteName}.url ${url}`,
          );
          assert.isTrue((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote);
          assert.isTrue((yield* driver.listRefs({ cwd })).hasPrimaryRemote);
        }),
    );

    it.effect.each(["\n", "\r\n"])(
      "ensureRemote preserves spaces in fetch URLs and reserves their names (%j)",
      (lineEnding) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fetchUrl = " ../team repos/shared (fetch) [blob:none].git ";
          const pushUrl = "../team repos/push (push).git";
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["remote", "add", "origin", fetchUrl]);
          yield* git(cwd, ["remote", "set-url", "--push", "origin", pushUrl]);
          yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
          yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
          const liveDriver = yield* GitVcsDriver.GitVcsDriver;
          const listing = yield* liveDriver.execute({
            cwd,
            args: ["remote", "-v"],
            operation: "test",
          });
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args[0] === "remote" &&
            command.args[1] === "-v"
              ? Effect.succeed(makeSuccessfulHandle(listing.stdout.replace(/\r?\n/g, lineEnding)))
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          assert.equal(
            yield* driver.ensureRemote({ cwd, preferredName: "origin", url: fetchUrl }),
            "origin",
          );
          assert.equal(
            yield* driver.ensureRemote({ cwd, preferredName: "origin", url: pushUrl }),
            "origin-1",
          );
          const fetch = yield* liveDriver.execute({
            cwd,
            args: ["config", "--get", "remote.origin.url"],
            operation: "test",
          });
          const push = yield* liveDriver.execute({
            cwd,
            args: ["config", "--get", "remote.origin.pushurl"],
            operation: "test",
          });
          assert.equal(fetch.stdout, `${fetchUrl}\n`);
          assert.equal(push.stdout, `${pushUrl}\n`);
          assert.equal(yield* git(cwd, ["config", "--get", "remote.origin-1.url"]), pushUrl);
        }),
    );

    it.effect("ensureRemote returns the remote a parallel call added for the same URL", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        // Hold the first add until both calls have listed remotes, so both decide to add.
        let listings = 0;
        const bothListed = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            if (args[0] === "remote" && args[1] === "-v") {
              listings += 1;
              if (listings === 2) yield* Deferred.succeed(bothListed, undefined);
            }
            if (args[0] === "remote" && args[1] === "add") yield* Deferred.await(bothListed);
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const input = { cwd, preferredName: "fork", url: "https://github.com/fork/onicode.git" };

        const names = yield* Effect.all([driver.ensureRemote(input), driver.ensureRemote(input)], {
          concurrency: "unbounded",
        });

        assert.deepEqual(names, ["fork", "fork"]);
      }),
    );

    it.effect("retries a config write while another process holds the config lock", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const lockPath = path.join(cwd, ".git", "config.lock");
        yield* fileSystem.writeFileString(lockPath, "");
        const { driver, failures } = yield* makeDriverReleasingLock(
          (args) => args[1] === "onicode.test",
          lockPath,
        );

        // The retry waits on the real clock; the lock is already gone by then.
        yield* TestClock.withLive(
          driver.writeConfigValue({ cwd, key: "onicode.test", value: "written" }),
        );

        assert.equal(yield* Ref.get(failures), 1);
        assert.equal(yield* git(cwd, ["config", "onicode.test"]), "written");
      }),
    );

    // chmod cannot make a file unreadable on Windows.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "creates a worktree once Git can read the config it failed to open",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const configPath = path.join(cwd, ".git", "config");
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "feature");
          // Git for Windows cannot open the config while a sibling renames config.lock over it.
          let attempts = 0;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
              const addsWorktree =
                args.includes("worktree") && args.includes("add") && !args.includes("-h");
              if (!addsWorktree) return yield* delegate.spawn(command);
              attempts += 1;
              if (attempts > 1) return yield* delegate.spawn(command);
              yield* fileSystem.chmod(configPath, 0o000);
              const handle = yield* delegate.spawn(command);
              return ChildProcessSpawner.makeHandle({
                ...handle,
                exitCode: handle.exitCode.pipe(
                  Effect.ensuring(fileSystem.chmod(configPath, 0o644).pipe(Effect.orDie)),
                ),
              });
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/readable",
          });

          assert.equal(attempts, 2);
          assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "feature/readable");
        }),
    );

    it.effect.each(["createWorktree", "switchRef"] as const)(
      "tracks a remote start point once another process releases the config lock: %s",
      (operation) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", `${initialBranch}:refs/heads/feature/tracked`]);
          yield* git(cwd, ["fetch", "origin"]);
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const lockPath = path.join(cwd, ".git", "config.lock");
          yield* fileSystem.writeFileString(lockPath, "");
          const { driver, failures } = yield* makeDriverReleasingLock(
            (args) => args.some((arg) => arg.startsWith("--set-upstream-to")),
            lockPath,
          );

          // The upstream retry waits on the real clock; the lock is already gone by then.
          if (operation === "createWorktree") {
            yield* TestClock.withLive(
              driver.createWorktree({
                cwd,
                path: path.join(yield* makeTmpDir("git-worktrees-"), "tracked"),
                refName: "origin/feature/tracked",
                newRefName: "feature/tracked",
              }),
            );
          } else {
            const switched = yield* TestClock.withLive(
              driver.switchRef({ cwd, refName: "origin/feature/tracked" }),
            );
            assert.equal(switched.refName, "feature/tracked");
          }

          assert.equal(yield* Ref.get(failures), 1);
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature/tracked@{upstream}"]),
            "origin/feature/tracked",
          );
        }),
    );

    it.effect(
      "leaves no untracked branch behind when the config stays locked during a switch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", remote]);
          yield* git(cwd, ["push", "upstream", `${initialBranch}:refs/heads/feature`]);
          yield* git(cwd, ["fetch", "upstream"]);
          const fileSystem = yield* FileSystem.FileSystem;
          const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
          yield* fileSystem.writeFileString(lockPath, "");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          // The upstream retry waits on the real clock before giving up.
          yield* TestClock.withLive(driver.switchRef({ cwd, refName: "upstream/feature" })).pipe(
            Effect.flip,
          );
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(yield* git(cwd, ["branch", "--list", "feature"]), "");

          yield* fileSystem.remove(lockPath);
          const switched = yield* driver.switchRef({ cwd, refName: "upstream/feature" });
          assert.equal(switched.refName, "feature");
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature@{upstream}"]),
            "upstream/feature",
          );
        }),
    );

    it.effect("fetches a remote branch into a tracking branch past another process's lock", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `${initialBranch}:refs/heads/pr-head`]);
        const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
        yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
        const { driver, failures } = yield* makeDriverReleasingLock(
          (args) => args.some((arg) => arg.startsWith("--set-upstream-to")),
          lockPath,
        );

        yield* TestClock.withLive(
          driver.fetchRemoteBranch({
            cwd,
            remoteName: "origin",
            remoteBranch: "pr-head",
            localBranch: "review/pr-head",
          }),
        );

        assert.equal(yield* Ref.get(failures), 1);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "review/pr-head@{upstream}"]),
          "origin/pr-head",
        );
      }),
    );

    // regression: #12485 explain fetch failures without exposing remote output
    it.effect("explains a real fetch failure for a missing local remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const missingRemote = `${cwd}/private-missing-remote`;
        yield* git(cwd, ["remote", "add", "origin", missingRemote]);
        const error = yield* driver.fetchRemote({ cwd, remoteName: "origin" }).pipe(Effect.flip);
        assert.include(error.detail, "could not access the remote repository");
        assert.equal(error.exitCode, 128);
        assert.isAbove(error.stderrLength ?? 0, 0);
        assert.notInclude(error.detail, missingRemote);
        assert.notProperty(error, "stderr");
      }),
    );

    it.effect("fetches from a configured remote whose name looks like an option", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        // Remote names come from .git/config. Read as an option, this one runs `touch` in cwd.
        const remoteName = "--upload-pack=touch${IFS}oni-marker;false";
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, [
          "push",
          remote,
          `HEAD:refs/heads/${initialBranch}`,
          "HEAD:refs/pull/7/head",
        ]);
        yield* git(cwd, ["config", `remote.${remoteName}.url`, remote]);

        assert.equal(yield* driver.resolvePrimaryRemoteName(cwd), remoteName);
        yield* driver.fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch: initialBranch });
        yield* driver.fetchRemote({ cwd, remoteName });
        const head = yield* driver.fetchRefCommit({ cwd, ref: "refs/pull/7/head" });

        assert.isFalse(yield* fileSystem.exists((yield* Path.Path).join(cwd, "oni-marker")));
        assert.equal(head.commitSha, yield* git(cwd, ["rev-parse", "HEAD"]));
        assert.equal(
          yield* git(cwd, ["rev-parse", `refs/remotes/${remoteName}/${initialBranch}`]),
          head.commitSha,
        );
      }),
    );

    it.effect("ensureRemote reuses an existing remote across ssh/https transport variants", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(cwd, ["remote", "add", "origin", "https://github.com/aislopware/onicode.git"]);

        const reusedForSsh = yield* driver.ensureRemote({
          cwd,
          preferredName: "aislopware",
          url: "git@github.com:aislopware/onicode.git",
        });
        assert.equal(reusedForSsh, "origin");

        const reusedForSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "aislopware",
          url: "ssh://git@github.com/aislopware/onicode",
        });
        assert.equal(reusedForSshScheme, "origin");

        const reusedForBareSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "aislopware",
          url: "ssh://github.com/aislopware/onicode",
        });
        assert.equal(reusedForBareSshScheme, "origin");

        const reusedForSshPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "aislopware",
          url: "ssh://git@github.com:22/aislopware/onicode",
        });
        assert.equal(reusedForSshPort, "origin");

        const reusedForSshWithPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "aislopware",
          url: "ssh://git@github.com:22/aislopware/onicode.git",
        });
        assert.equal(reusedForSshWithPort, "origin");

        const addedForFork = yield* driver.ensureRemote({
          cwd,
          preferredName: "octocat",
          url: "git@github.com:octocat/onicode.git",
        });
        assert.equal(addedForFork, "octocat");
        assert.equal(yield* git(cwd, ["remote"]), "octocat\norigin");
      }),
    );
  });

  describe("commit context", () => {
    it.effect("reads history through a chain of shared clones", () =>
      Effect.gen(function* () {
        const root = yield* makeTmpDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const seed = `${root}/clone-0`;
        yield* fileSystem.makeDirectory(seed);
        yield* initRepoWithCommit(seed);
        let previous = seed;
        for (let index = 1; index <= 6; index += 1) {
          const next = `${root}/clone-${index}`;
          yield* git(root, ["clone", "--quiet", "--shared", previous, next]);
          previous = next;
        }
        // Six shared clones deep is within Git's alternate limit, not one level deeper.
        yield* writeTextFile(previous, "README.md", "changed\n");
        const chained = yield* driver.prepareCommitContext(previous, ["README.md"]);
        assert.include(chained?.stagedSummary ?? "", "M\tREADME.md");
        assert.include(chained?.stagedPatch ?? "", "-# test");
      }),
    );

    it.effect("leaves no objects behind when no commit follows, in a linked worktree too", () =>
      Effect.gen(function* () {
        const repo = yield* makeTmpDir();
        yield* initRepoWithCommit(repo);
        const linked = `${repo}/linked`;
        yield* git(repo, ["worktree", "add", "--quiet", linked]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        for (const cwd of [repo, linked]) {
          yield* writeTextFile(cwd, "README.md", `changed in ${cwd}\n`);
          yield* writeTextFile(cwd, "draft.txt", `drafted in ${cwd}\n`);
          const blobs = [
            yield* git(cwd, ["hash-object", "draft.txt"]),
            yield* git(cwd, ["hash-object", "README.md"]),
          ];
          const context = yield* driver.prepareCommitContext(cwd);
          assert.include(context?.stagedPatch ?? "", `+drafted in ${cwd}`);
          assert.include(context?.stagedPatch ?? "", "-# test");
          for (const blob of blobs) {
            const probe = yield* driver.execute({
              operation: "GitVcsDriver.test.git",
              cwd,
              args: ["cat-file", "-e", blob],
              allowNonZeroExit: true,
              timeoutMs: 10_000,
            });
            assert.notEqual(probe.exitCode, 0, `${blob} stayed in the repository`);
          }
        }
      }),
    );

    it.effect("prepares source patches without running textconv", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["config", "diff.probe.textconv", "touch textconv-ran; echo converted"]);
        yield* writeTextFile(cwd, ".gitattributes", "*.doc diff=probe\n");
        yield* writeTextFile(cwd, "notes.doc", "original source\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "source document"]);
        yield* writeTextFile(cwd, "notes.doc", "updated source\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;

        const context = yield* driver.prepareCommitContext(cwd, ["notes.doc"]);

        assert.include(context?.stagedPatch ?? "", "-original source");
        assert.include(context?.stagedPatch ?? "", "+updated source");
        assert.notInclude(context?.stagedPatch ?? "", "converted");
        assert.include(context?.stagedSummary ?? "", "notes.doc");
        assert.isFalse(yield* fileSystem.exists(`${cwd}/textconv-ran`));
      }),
    );

    it.effect("can omit the patch while preserving change detection and the real index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        assert.isNull(yield* driver.prepareCommitContext(cwd, undefined, { includePatch: false }));
        yield* writeTextFile(cwd, "selected.txt", "selected content\n");
        yield* writeTextFile(cwd, "other.txt", "other content\n");
        yield* git(cwd, ["add", "other.txt"]);
        const before = yield* git(cwd, ["diff", "--cached"]);
        const summaryOnly = yield* driver.prepareCommitContext(cwd, ["selected.txt"], {
          includePatch: false,
        });
        assert.include(summaryOnly?.stagedSummary ?? "", "selected.txt");
        assert.notInclude(summaryOnly?.stagedSummary ?? "", "other.txt");
        assert.equal(summaryOnly?.stagedPatch, "");
        const full = yield* driver.prepareCommitContext(cwd, ["selected.txt"]);
        assert.equal(full?.stagedSummary, summaryOnly?.stagedSummary);
        assert.include(full?.stagedPatch ?? "", "+selected content");
        assert.equal(yield* git(cwd, ["diff", "--cached"]), before);
      }),
    );

    it.effect.each(["root", "aliased-nested"] as const)(
      "prepares selected files without staging and commits only those files from %s",
      (location) =>
        Effect.gen(function* () {
          const sandbox = yield* makeTmpDir();
          const path = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const repository = path.join(sandbox, "repo");
          const nested = path.join(repository, "sub", "dir");
          yield* fileSystem.makeDirectory(nested, { recursive: true });
          yield* initRepoWithCommit(repository);
          const cwd = location === "aliased-nested" ? path.join(sandbox, "link") : repository;
          if (location === "aliased-nested") NodeFS.symlinkSync(nested, cwd, "junction");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const selected = "sub/dir/a.txt";
          yield* writeTextFile(repository, selected, "a\n");
          yield* writeTextFile(repository, "b.txt", "b\n");

          const context = yield* driver.prepareCommitContext(cwd, [selected]);
          assert.include(context?.stagedSummary ?? "", "a.txt");
          assert.notInclude(context?.stagedSummary ?? "", "b.txt");
          assert.equal(yield* git(repository, ["diff", "--cached", "--name-only"]), "");

          // A selected file staged and then reverted stages to nothing, like git commit --only.
          const head = yield* git(repository, ["rev-parse", "HEAD"]);
          yield* writeTextFile(repository, "README.md", "staged\n");
          yield* git(repository, ["add", "README.md"]);
          yield* git(repository, ["restore", "--source=HEAD", "--worktree", "--", "README.md"]);
          const empty = yield* driver
            .commit(cwd, "Empty", "", { stage: { filePaths: ["README.md"] } })
            .pipe(Effect.flip);
          assert.equal(empty._tag, "GitNothingToCommitError");
          assert.equal(yield* git(repository, ["rev-parse", "HEAD"]), head);

          yield* writeTextFile(repository, "README.md", "for the next commit\n");
          yield* git(repository, ["add", "README.md"]);
          yield* writeTextFile(repository, "README.md", "still editing\n");
          const commit = yield* driver.commit(cwd, "Add a", "", {
            stage: { filePaths: [location === "root" ? "sub/" : selected] },
          });
          assert.match(commit.commitSha, /^[a-f0-9]{40}$/);
          assert.equal(yield* git(repository, ["log", "-1", "--pretty=%s"]), "Add a");
          assert.equal(
            yield* git(repository, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]),
            selected,
          );
          const status = yield* git(repository, ["status", "--porcelain"]);
          assert.equal(yield* git(repository, ["show", ":README.md"]), "for the next commit");
          assert.include(status, "MM README.md");
          assert.include(status, "?? b.txt");
          assert.notInclude(status, "a.txt");
        }),
    );

    it.effect("commits nothing when the checkout moves while the commit stages", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["switch", "--quiet", "-c", "feature"]);
        yield* writeTextFile(cwd, "other.txt", "other\n");
        yield* git(cwd, ["add", "other.txt"]);
        yield* git(cwd, ["commit", "--quiet", "-m", "Add other"]);
        const featureHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["switch", "--quiet", initialBranch]);
        yield* git(cwd, ["config", "core.hooksPath", ".git/hooks"]);
        yield* writeTextFile(cwd, "notes.txt", "notes\n");
        // Switch once staging writes the real index, as a concurrent terminal checkout would.
        yield* (yield* FileSystem.FileSystem).writeFileString(
          (yield* Path.Path).join(cwd, ".git", "hooks", "post-index-change"),
          '#!/bin/sh\n[ -z "$GIT_INDEX_FILE" ] || exit 0\ngit diff --cached --quiet -- notes.txt && exit 0\nrm .git/hooks/post-index-change\ngit switch --quiet feature\n',
          { mode: 0o755 },
        );

        const error = yield* driver
          .commit(cwd, "Add notes", "", {
            stage: { filePaths: ["notes.txt"] },
            expectedBranch: initialBranch,
          })
          .pipe(Effect.flip);

        assert.include(error.detail, `${initialBranch} is no longer checked out`);
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "feature");
        assert.equal(yield* git(cwd, ["rev-parse", initialBranch]), head);
        assert.equal(yield* git(cwd, ["rev-parse", "feature"]), featureHead);
        // The rejected commit must keep the switched checkout's index, not restore the old one.
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "A  notes.txt");
      }),
    );

    it.effect("stops a selected-file commit when another process holds the index lock", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "staged.txt", "staged\n");
        yield* git(cwd, ["add", "staged.txt"]);
        const lockPath = (yield* Path.Path).join(cwd, ".git", "index.lock");
        yield* (yield* FileSystem.FileSystem).writeFileString(lockPath, "");
        const { driver } = yield* makeDriverReleasingLock(
          (args) => args.includes("reset"),
          lockPath,
        );

        const error = yield* driver
          .commit(cwd, "Add a", "", { stage: { filePaths: ["a.txt"] } })
          .pipe(Effect.flip);

        assert.equal(error.operation, "GitVcsDriver.commit.reset");
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "staged.txt");
      }),
    );

    it.effect.each([
      { location: "root", ref: "refs/heads/MERGE_HEAD" },
      { location: "nested", ref: "refs/heads/MERGE_HEAD" },
      { location: "worktree", ref: "refs/heads/MERGE_HEAD" },
      { location: "root", ref: "refs/tags/MERGE_HEAD" },
      { location: "nested", ref: "refs/tags/MERGE_HEAD" },
      { location: "worktree", ref: "refs/tags/MERGE_HEAD" },
    ])(
      "commits selected files with a MERGE_HEAD ref and no merge ($location, $ref)",
      ({ location, ref }) =>
        Effect.gen(function* () {
          let cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const originalHead = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["update-ref", ref, originalHead]);
          if (location === "worktree") {
            const linked = path.join(yield* makeTmpDir(), "linked");
            yield* git(cwd, ["worktree", "add", "-b", "linked", linked]);
            cwd = linked;
          }
          const commitCwd = location === "nested" ? path.join(cwd, "nested") : cwd;
          yield* fs.makeDirectory(commitCwd, { recursive: true });
          yield* writeTextFile(cwd, "selected.txt", "selected\n");
          yield* writeTextFile(cwd, "unrelated.txt", "unrelated\n");
          const mergePath = yield* git(commitCwd, ["rev-parse", "--git-path", "MERGE_HEAD"]);
          assert.isFalse(yield* fs.exists(path.resolve(commitCwd, mergePath)));

          yield* driver.commit(commitCwd, "Selected without merge", "", {
            stage: { filePaths: ["selected.txt"] },
          });

          assert.equal(yield* git(cwd, ["show", "-s", "--format=%P", "HEAD"]), originalHead);
          assert.equal(
            yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]),
            "selected.txt",
          );
          assert.equal(yield* git(cwd, ["rev-parse", ref]), originalHead);
          assert.include(yield* git(cwd, ["status", "--porcelain"]), "?? unrelated.txt");
        }),
    );

    it.effect.each([
      { location: "root", conflict: false, encoding: "utf8" },
      { location: "nested", conflict: false, encoding: "utf8" },
      // A project folder that is a symlink to a repository subdirectory.
      ...(symlinksSupported ? [{ location: "symlinked", conflict: false, encoding: "utf8" }] : []),
      { location: "worktree", conflict: false, encoding: "utf8" },
      { location: "root", conflict: true, encoding: "utf8" },
      { location: "nested", conflict: true, encoding: "utf8" },
      { location: "worktree", conflict: true, encoding: "utf8" },
      { location: "root", conflict: true, encoding: "utf16le" },
      { location: "root", conflict: true, encoding: "utf16le", large: true },
    ])(
      "rejects selected-file merge commits without mutation ($location, conflict: $conflict, $encoding)",
      ({ location, conflict, encoding, large }) =>
        Effect.gen(function* () {
          let cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const writeReadme = (text: string) =>
            Effect.sync(() =>
              NodeFS.writeFileSync(
                NodePath.join(cwd, "README.md"),
                encoding === "utf16le" ? Buffer.from(`\ufeff${text}`, "utf16le") : text,
              ),
            );
          if (encoding === "utf16le") {
            yield* writeTextFile(
              cwd,
              ".gitattributes",
              "README.md text working-tree-encoding=UTF-16\n",
            );
            yield* writeReadme("base\n");
            yield* git(cwd, ["add", "."]);
            yield* git(cwd, ["commit", "-m", "Declare UTF-16 encoding"]);
          }
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* git(cwd, ["checkout", "-b", "feature"]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          if (conflict) yield* writeReadme("feature version\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Feature"]);
          const featureHead = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", initialBranch]);
          yield* writeTextFile(cwd, "main.txt", "main\n");
          if (conflict) yield* writeReadme("main version\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Main"]);
          const mainHead = yield* git(cwd, ["rev-parse", "HEAD"]);
          if (location === "worktree") {
            const worktree = path.join(yield* makeTmpDir(), "linked");
            yield* git(cwd, ["worktree", "add", "-b", "linked", worktree]);
            cwd = worktree;
          }
          const merge = yield* driver.execute({
            operation: "test.merge",
            cwd,
            args: ["merge", "--no-commit", "--no-ff", "feature"],
            allowNonZeroExit: true,
          });
          assert.equal(merge.exitCode, conflict ? 1 : 0);
          yield* writeTextFile(cwd, "unrelated.txt", "unrelated\n");
          let commitCwd =
            location === "nested" || location === "symlinked" ? path.join(cwd, "nested") : cwd;
          yield* fs.makeDirectory(commitCwd, { recursive: true });
          if (location === "symlinked") {
            const alias = path.join(yield* makeTmpDir(), "alias");
            yield* fs.symlink(commitCwd, alias);
            commitCwd = alias;
          }
          const gitDir = yield* git(cwd, ["rev-parse", "--absolute-git-dir"]);
          const names = ["index", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "ORIG_HEAD"];
          const before = names.map((name) => NodeFS.readFileSync(path.join(gitDir, name)));
          const files = ["README.md", "feature.txt", "main.txt", "unrelated.txt"];
          const contents = files.map((name) => NodeFS.readFileSync(path.join(cwd, name)));
          const unmerged = yield* git(cwd, ["ls-files", "--unmerged"]);

          const result = yield* driver
            .commit(commitCwd, "Partial merge", "", { stage: { filePaths: ["feature.txt"] } })
            .pipe(Effect.result);
          if (Result.isSuccess(result)) {
            const parents = yield* git(cwd, ["show", "-s", "--format=%P", "HEAD"]);
            assert.fail(
              `Selected merge commit succeeded with parents ${parents}; MERGE_HEAD exists: ${NodeFS.existsSync(path.join(gitDir, "MERGE_HEAD"))}`,
            );
          } else {
            assert.include(result.failure.detail, "Cannot commit selected files during a merge");
            assert.include(result.failure.detail, "Commit all files");
          }
          assert.deepEqual(
            names.map((name) => NodeFS.readFileSync(path.join(gitDir, name))),
            before,
          );
          assert.deepEqual(
            files.map((name) => NodeFS.readFileSync(path.join(cwd, name))),
            contents,
          );
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mainHead);
          assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), unmerged);

          const resolvedText = `Heading\n=======\n\nresolved${large ? "x".repeat(17 * 1024 * 1024) : ""}\n`;
          if (conflict) {
            const unresolved = yield* driver
              .commit(commitCwd, "Unresolved merge", "", { stage: {} })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(unresolved), "committed an unresolved conflict");
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mainHead);
            assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), unmerged);
            // A lone "=======" is a heading underline, not a conflict boundary.
            yield* writeReadme(resolvedText);
            assert.isNotNull(
              yield* driver.prepareCommitContext(commitCwd, undefined, { includePatch: false }),
            );
          }
          yield* driver.commit(commitCwd, "Finish merge", "", { stage: {} });
          assert.equal(
            yield* git(cwd, ["show", "-s", "--format=%P", "HEAD"]),
            `${mainHead} ${featureHead}`,
          );
          assert.isFalse(NodeFS.existsSync(path.join(gitDir, "MERGE_HEAD")));
          assert.equal(yield* git(cwd, ["show", "HEAD:feature.txt"]), "feature");
          assert.equal(yield* git(cwd, ["show", "HEAD:unrelated.txt"]), "unrelated");
          if (large) {
            assert.equal(
              yield* git(cwd, ["cat-file", "-s", "HEAD:README.md"]),
              String(Buffer.byteLength(resolvedText)),
            );
          } else if (conflict)
            assert.equal(
              yield* git(cwd, ["show", "HEAD:README.md"]),
              "Heading\n=======\n\nresolved",
            );
        }),
    );

    it.effect("reports a merge resolved to HEAD's tree as committable", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A branch named MERGE_HEAD is not a merge in progress.
        yield* git(cwd, ["branch", "MERGE_HEAD"]);
        assert.isNull(yield* driver.prepareCommitContext(cwd, undefined, { includePatch: false }));
        const empty = yield* driver.commit(cwd, "Empty", "", { stage: {} }).pipe(Effect.flip);
        assert.equal(empty._tag, "GitNothingToCommitError");
        yield* git(cwd, ["branch", "-D", "MERGE_HEAD"]);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* writeTextFile(cwd, "README.md", "feature version\n");
        yield* git(cwd, ["commit", "-am", "Feature"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* writeTextFile(cwd, "README.md", "main version\n");
        yield* git(cwd, ["commit", "-am", "Main"]);
        const merge = yield* driver.execute({
          operation: "test.merge",
          cwd,
          args: ["merge", "feature"],
          allowNonZeroExit: true,
        });
        assert.equal(merge.exitCode, 1);
        yield* writeTextFile(cwd, "README.md", "main version\n");

        assert.isNotNull(
          yield* driver.prepareCommitContext(cwd, undefined, { includePatch: false }),
        );
        const mainHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        const featureHead = yield* git(cwd, ["rev-parse", "feature"]);
        yield* driver.commit(cwd, "Merge feature", "", { stage: {} });
        assert.equal(
          yield* git(cwd, ["show", "-s", "--format=%P", "HEAD"]),
          `${mainHead} ${featureHead}`,
        );
      }),
    );

    it.effect.each([
      { operation: "cherry-pick", head: "CHERRY_PICK_HEAD", refs: "files" },
      { operation: "revert", head: "REVERT_HEAD", refs: "files" },
      // Reftable keeps CHERRY_PICK_HEAD and REVERT_HEAD as refs with no file under .git.
      { operation: "cherry-pick", head: "CHERRY_PICK_HEAD", refs: "reftable" },
      { operation: "revert", head: "REVERT_HEAD", refs: "reftable" },
    ])(
      "rejects selected-file commits during a $operation ($refs)",
      ({ operation, head, refs }, ctx) =>
        Effect.gen(function* () {
          if (refs === "reftable" && !gitHasReftable)
            return ctx.skip("Needs Git 2.45 or later for reftable.");
          const cwd = yield* makeTmpDir();
          if (refs === "reftable") yield* commitInitialRepo(cwd, ["--ref-format=reftable"]);
          else yield* initRepoWithCommit(cwd);
          // Reftable leaves .git/HEAD as a stub, so ask Git for the branch.
          const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["checkout", "-b", "other"]);
          yield* writeTextFile(cwd, "README.md", "other version\n");
          yield* writeTextFile(cwd, "picked.txt", "picked\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Other"]);
          if (operation === "cherry-pick") yield* git(cwd, ["checkout", initialBranch]);
          yield* writeTextFile(cwd, "README.md", "main version\n");
          yield* git(cwd, ["commit", "-am", "Main"]);
          const originalHead = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["branch", head]);
          const result = yield* driver.execute({
            operation: `test.${operation}`,
            cwd,
            args: [operation, operation === "cherry-pick" ? "other" : "HEAD~1"],
            allowNonZeroExit: true,
          });
          assert.equal(result.exitCode, 1);
          yield* writeTextFile(cwd, "README.md", "resolved version\n");
          yield* git(cwd, ["add", "README.md"]);
          const selected = operation === "cherry-pick" ? "picked.txt" : "README.md";

          const commit = yield* driver
            .commit(cwd, "Partial", "", { stage: { filePaths: [selected] } })
            .pipe(Effect.result);

          assert.isTrue(Result.isFailure(commit), `Selected-file ${operation} commit succeeded`);
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), originalHead);
          assert.equal(
            yield* git(cwd, [
              "-c",
              "core.warnAmbiguousRefs=false",
              "rev-parse",
              "--verify",
              "--symbolic-full-name",
              head,
            ]),
            head,
          );
        }),
    );

    it.effect("rejects selected-file commits during a multi-commit no-commit cherry-pick", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "a.txt", "base a\n");
        yield* writeTextFile(cwd, "b.txt", "base b\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Base"]);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* writeTextFile(cwd, "a.txt", "feature a\n");
        yield* writeTextFile(cwd, "b.txt", "feature b\n");
        yield* git(cwd, ["commit", "-am", "Feature one"]);
        yield* writeTextFile(cwd, "later.txt", "later\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Feature two"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* writeTextFile(cwd, "a.txt", "main a\n");
        yield* writeTextFile(cwd, "b.txt", "main b\n");
        yield* git(cwd, ["commit", "-am", "Main"]);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const started = yield* driver.execute({
          operation: "test.sequencer",
          cwd,
          args: ["cherry-pick", "--no-commit", "feature~1", "feature"],
          allowNonZeroExit: true,
        });
        assert.equal(started.exitCode, 1);
        yield* writeTextFile(cwd, "a.txt", "resolved a\n");
        const gitDir = yield* git(cwd, ["rev-parse", "--absolute-git-dir"]);
        assert.isFalse(NodeFS.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD")));
        const names = ["index", "sequencer/todo", "sequencer/head"];
        const before = names.map((name) => NodeFS.readFileSync(path.join(gitDir, name)));

        const error = yield* driver
          .commit(cwd, "Partial", "", { stage: { filePaths: ["a.txt"] } })
          .pipe(Effect.flip);
        assert.include(error.detail, "Cannot commit selected files during a cherry-pick or revert");
        assert.deepEqual(
          names.map((name) => NodeFS.readFileSync(path.join(gitDir, name))),
          before,
        );
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
      }),
    );

    it.effect("treats selected file paths literally", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* writeTextFile(cwd, "selected[1].txt", "literal\n");
        yield* writeTextFile(cwd, "selected1.txt", "pattern match\n");

        const context = yield* driver.prepareCommitContext(cwd, ["selected[1].txt"]);

        assert.include(context?.stagedSummary ?? "", "selected[1].txt");
        assert.notInclude(context?.stagedSummary ?? "", "selected1.txt");
        assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "");
        yield* driver.commit(cwd, "Add literal path", "", {
          stage: { filePaths: ["selected[1].txt"] },
        });
        assert.equal(
          yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]),
          "selected[1].txt",
        );

        const status = yield* git(cwd, ["status", "--porcelain"]);
        assert.include(status, "?? selected1.txt");
      }),
    );

    // Windows file names cannot hold a carriage return.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "refuses to commit a conflicted file whose name holds a carriage return",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const file = "a\rb.txt";
          yield* writeTextFile(cwd, file, "base\n");
          yield* git(cwd, ["add", file]);
          yield* git(cwd, ["commit", "-m", "Add file"]);
          yield* writeTextFile(cwd, file, "stashed version\n");
          yield* git(cwd, ["stash"]);
          yield* writeTextFile(cwd, file, "committed version\n");
          yield* git(cwd, ["commit", "-am", "Change file"]);
          const pop = yield* driver.execute({
            operation: "test.stashPop",
            cwd,
            args: ["stash", "pop"],
            allowNonZeroExit: true,
          });
          assert.equal(pop.exitCode, 1);

          const error = yield* driver.prepareCommitContext(cwd).pipe(Effect.flip);
          assert.equal(
            error.detail,
            `Cannot commit with unresolved merge conflicts in ${file}. Resolve them, then commit.`,
          );
        }),
    );

    it.effect("keeps other files conflicted through a selected-file commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // git stash pop leaves README.md conflicted with no merge in progress.
        yield* writeTextFile(cwd, "README.md", "stashed version\n");
        yield* git(cwd, ["stash"]);
        yield* writeTextFile(cwd, "README.md", "committed version\n");
        yield* writeTextFile(cwd, "same.txt", "same\n");
        yield* writeTextFile(cwd, "gone.txt", "gone\n");
        yield* git(cwd, ["add", "same.txt", "gone.txt"]);
        yield* git(cwd, ["commit", "-am", "Change README"]);
        const pop = yield* driver.execute({
          operation: "test.stashPop",
          cwd,
          args: ["stash", "pop"],
          allowNonZeroExit: true,
        });
        assert.equal(pop.exitCode, 1);
        const unmerged = yield* git(cwd, ["ls-files", "--unmerged"]);

        // A selected file staged and then reverted has nothing to commit despite the conflict.
        const unchangedHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "same.txt", "staged\n");
        yield* git(cwd, ["add", "same.txt"]);
        yield* git(cwd, ["restore", "--source=HEAD", "--worktree", "--", "same.txt"]);
        const empty = yield* driver
          .commit(cwd, "Empty", "", { stage: { filePaths: ["same.txt"] } })
          .pipe(Effect.flip);
        assert.equal(empty._tag, "GitNothingToCommitError");
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), unchangedHead);
        assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), unmerged);

        yield* (yield* FileSystem.FileSystem).remove((yield* Path.Path).join(cwd, "gone.txt"));
        yield* driver.commit(cwd, "Remove gone", "", { stage: { filePaths: ["gone.txt"] } });
        assert.equal(
          yield* git(cwd, ["show", "--pretty=", "--name-status", "HEAD"]),
          "D\tgone.txt",
        );
        // An untracked directory is listed, and selected, as the directory itself.
        yield* writeTextFile(cwd, "src/a.ts", "a\n");
        yield* driver.commit(cwd, "Add src", "", { stage: { filePaths: ["src/"] } });
        assert.equal(yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]), "src/a.ts");
        assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), unmerged);

        yield* writeTextFile(cwd, "other.txt", "other\n");
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nested = path.join(cwd, "nested");
        yield* fs.makeDirectory(nested);
        // A formatting hook stages its edit into the temporary index that --only commits from.
        yield* writeTextFile(
          cwd,
          ".git/hooks/pre-commit",
          "#!/bin/sh\necho formatted >> other.txt\ngit add other.txt\n",
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/pre-commit"), 0o755);

        yield* driver.commit(cwd, "Add other", "", { stage: { filePaths: ["other.txt"] } });

        assert.equal(yield* git(cwd, ["rev-parse", "HEAD~1"]), head);
        assert.equal(yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]), "other.txt");
        assert.equal(yield* git(cwd, ["show", "HEAD:other.txt"]), "other\nformatted");
        assert.equal(yield* git(cwd, ["show", ":other.txt"]), "other\nformatted");
        assert.equal(yield* git(cwd, ["ls-files", "--unmerged"]), unmerged);
        const all = yield* driver.prepareCommitContext(nested).pipe(Effect.flip);
        assert.equal(
          all.detail,
          "Cannot commit with unresolved merge conflicts in README.md. Resolve them, then commit.",
        );
      }),
    );

    it.effect.each([
      { name: "a plain index", config: {} },
      {
        name: "a split index whose base expires",
        config: {
          "core.splitIndex": "true",
          "splitIndex.maxPercentChange": "0",
          "splitIndex.sharedIndexExpire": "now",
        },
      },
    ])(
      "keeps the staged version of a selected file when a hook rejects the commit with $name",
      ({ config }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* writeTextFile(cwd, "a.txt", "committed\n");
          yield* writeTextFile(cwd, "b.txt", "committed\n");
          yield* initRepoWithCommit(cwd);
          for (const [key, value] of Object.entries(config)) {
            yield* git(cwd, ["config", key, value]);
          }
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeTextFile(cwd, "a.txt", "staged only\n");
          yield* git(cwd, ["add", "a.txt"]);
          yield* writeTextFile(cwd, "a.txt", "unstaged only\n");
          yield* writeTextFile(cwd, "b.txt", "excluded\n");
          yield* writeTextFile(cwd, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
          yield* fs.chmod(path.join(cwd, ".git/hooks/pre-commit"), 0o755);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);

          yield* driver
            .commit(cwd, "Rejected", "", { stage: { filePaths: ["a.txt"] } })
            .pipe(Effect.flip);

          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
          assert.equal(yield* git(cwd, ["show", ":a.txt"]), "staged only");
        }),
    );

    it.effect.each([
      { name: "the repository root", project: "" },
      { name: "a subdirectory", project: "nested" },
    ])(
      "keeps a file another process stages while a hook rejects a commit of $name",
      ({ project }) =>
        Effect.gen(function* () {
          const root = yield* makeTmpDir();
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = path.join(root, project);
          const selected = path.join(project, "selected");
          yield* writeTextFile(root, "notes", "baseline\n");
          yield* writeTextFile(root, selected, "baseline\n");
          yield* initRepoWithCommit(root);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(root, selected, "original staged content\n");
          yield* git(root, ["add", "--", selected]);
          yield* writeTextFile(root, selected, "working copy for attempted commit\n");
          // Git releases the index lock before pre-commit, so a terminal can stage while it runs.
          yield* writeTextFile(
            root,
            ".git/hooks/pre-commit",
            [
              "#!/bin/sh",
              "unset GIT_INDEX_FILE",
              "echo 'separately staged while checks ran' > notes",
              "git add -- notes || exit 2",
              "echo 'still editing' > notes",
              "exit 1",
              "",
            ].join("\n"),
          );
          yield* fs.chmod(path.join(root, ".git/hooks/pre-commit"), 0o755);
          const head = yield* git(root, ["rev-parse", "HEAD"]);

          yield* driver.commit(cwd, "Rejected", "", { stage: {} }).pipe(Effect.flip);

          assert.equal(yield* git(root, ["rev-parse", "HEAD"]), head);
          assert.equal(yield* git(root, ["show", ":notes"]), "separately staged while checks ran");
          assert.equal(yield* git(root, ["show", `:${selected}`]), "original staged content");
        }),
    );

    it.effect(
      "leaves nothing staged when a hook rejects the first commit of a new repository",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["config", "user.email", "test@test.com"]);
          yield* git(cwd, ["config", "user.name", "Test"]);
          yield* writeTextFile(cwd, "initial.txt", "hello\n");
          yield* writeTextFile(cwd, ".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.chmod(path.join(cwd, ".git/hooks/pre-commit"), 0o755);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* driver.commit(cwd, "Rejected", "", { stage: {} }).pipe(Effect.flip);

          assert.equal(yield* git(cwd, ["status", "--porcelain"]), "?? initial.txt");
        }),
    );

    const commitWithHooks = (
      hooks: Record<string, string>,
      options: {
        concurrent?: "add" | "commit";
        splitIndex?: boolean;
        truncate?: "committed" | "staged";
      } = {},
    ) =>
      Effect.gen(function* () {
        const { concurrent, splitIndex, truncate } = options;
        const cwd = yield* makeTmpDir();
        yield* writeTextFile(cwd, "format[1].txt", "original\n");
        yield* initRepoWithCommit(cwd);
        if (splitIndex) {
          yield* git(cwd, ["config", "core.splitIndex", "true"]);
          yield* git(cwd, ["config", "splitIndex.maxPercentChange", "0"]);
          yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "never"]);
        }
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        for (const [name, script] of Object.entries(hooks)) {
          yield* writeTextFile(cwd, `.git/hooks/${name}`, `#!/bin/sh\n${script}\n`);
          yield* fs.chmod(path.join(cwd, ".git/hooks", name), 0o755);
        }
        yield* writeTextFile(cwd, "a.txt", "a\n");
        yield* writeTextFile(cwd, "README.md", "saved in the index\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* writeTextFile(cwd, "README.md", "working copy\n");
        const events: string[] = [];
        const concurrentExit = yield* Ref.make<number | null>(null);
        const platform = yield* HostProcess.Platform;
        const env = { ...process.env, ...unsetInheritedRepositoryEnv(process.env, platform) };
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command)) return handle;
            if (
              truncate &&
              command.args.includes("--name-only") &&
              command.args.includes("-z") &&
              command.args.includes("--cached") === (truncate === "staged")
            ) {
              const padding = new Uint8Array(16 * 1024 * 1024 + 1).fill(0x20);
              return ChildProcessSpawner.makeHandle({
                ...handle,
                stdout: Stream.concat(Stream.make(padding), handle.stdout),
              });
            }
            if (!concurrent) return handle;
            const after =
              concurrent === "add"
                ? ["--cached", "--name-only", head]
                : ["rev-list", "--parents", "-1"];
            if (!after.every((arg) => command.args.includes(arg))) return handle;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    const file = concurrent === "add" ? "format[1].txt" : "a.txt";
                    yield* fs.writeFileString(path.join(cwd, file), "concurrent edit\n");
                    const args =
                      concurrent === "add"
                        ? ["--literal-pathspecs", "add", "--", file]
                        : [
                            "-c",
                            "core.hooksPath=.git/no-hooks",
                            "commit",
                            "--only",
                            "-m",
                            "Concurrent commit",
                            "--",
                            file,
                          ];
                    yield* Ref.set(
                      concurrentExit,
                      NodeChildProcess.spawnSync("git", args, { cwd, env }).status,
                    );
                  }).pipe(Effect.orDie),
                ),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const result = yield* driver
          .commit(cwd, "Add a", "", {
            stage: { filePaths: ["a.txt"] },
            progress: {
              onHookStarted: (hookName) => Effect.sync(() => void events.push(`start ${hookName}`)),
              onHookFinished: ({ hookName, exitCode }) =>
                Effect.sync(() => void events.push(`finish ${hookName} ${exitCode}`)),
            },
          })
          .pipe(Effect.result);
        return {
          cwd,
          head,
          events,
          committed: Result.isSuccess(result),
          indexSyncFailed: Result.isSuccess(result) && result.success.indexSyncFailed,
          concurrentExit: yield* Ref.get(concurrentExit),
        };
      });

    const formatExcludedFiles =
      "echo formatted > 'format[1].txt'\necho formatted > README.md\ngit --literal-pathspecs add -- 'format[1].txt' README.md";

    it.effect.each(["committed", "staged"] as const)(
      "reports incomplete index sync when the %s path list is truncated",
      (truncate) =>
        Effect.gen(function* () {
          const { cwd, committed, indexSyncFailed } = yield* commitWithHooks(
            { "pre-commit": formatExcludedFiles },
            { truncate },
          );
          assert.isTrue(committed);
          assert.isTrue(indexSyncFailed);
          assert.equal(yield* git(cwd, ["show", "HEAD:format[1].txt"]), "formatted");
          assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "original");
          assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
        }),
    );

    it.effect("keeps the real split-index base through scratch reconciliation", () =>
      Effect.gen(function* () {
        const { cwd, committed } = yield* commitWithHooks(
          {
            "pre-commit": formatExcludedFiles,
            "post-commit":
              "git rev-parse --shared-index-path > .git/original-index-base\ngit config splitIndex.sharedIndexExpire now",
          },
          { splitIndex: true },
        );
        assert.isTrue(committed);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = (yield* fs.readFileString(path.join(cwd, ".git/original-index-base"))).trim();
        assert.isNotEmpty(base);
        assert.isTrue(yield* fs.exists(path.resolve(cwd, base)));
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect("holds the index lock while synchronizing hook edits from a partial commit", () =>
      Effect.gen(function* () {
        const { cwd, committed, concurrentExit } = yield* commitWithHooks(
          { "pre-commit": formatExcludedFiles },
          { concurrent: "add" },
        );
        assert.isTrue(committed);
        assert.equal(concurrentExit, 128);
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
        yield* git(cwd, ["--literal-pathspecs", "add", "--", "format[1].txt"]);
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "concurrent edit");
      }),
    );

    it.effect("syncs the selected index against the latest HEAD after a concurrent commit", () =>
      Effect.gen(function* () {
        const { cwd, committed, concurrentExit } = yield* commitWithHooks(
          { "pre-commit": formatExcludedFiles },
          { concurrent: "commit" },
        );
        assert.isTrue(committed);
        assert.equal(concurrentExit, 0);
        assert.equal(yield* git(cwd, ["show", "HEAD:a.txt"]), "concurrent edit");
        assert.equal(yield* git(cwd, ["show", ":a.txt"]), "concurrent edit");
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect("uses the partial commit's own parent when a hook moves HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "README.md", "saved in the index\n");
        yield* git(cwd, ["add", "README.md"]);
        const savedTree = yield* git(cwd, ["write-tree"]);
        const otherParent = yield* git(cwd, [
          "commit-tree",
          savedTree,
          "-p",
          "HEAD",
          "-m",
          "Other parent",
        ]);
        yield* writeTextFile(cwd, "README.md", "other commit\n");
        yield* git(cwd, ["add", "README.md"]);
        const otherTree = yield* git(cwd, ["write-tree"]);
        const otherHead = yield* git(cwd, [
          "commit-tree",
          otherTree,
          "-p",
          otherParent,
          "-m",
          "Other commit",
        ]);
        yield* git(cwd, ["reset", "--quiet", otherParent, "--", "README.md"]);
        yield* writeTextFile(cwd, "a.txt", "selected\n");
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-commit",
          `#!/bin/sh\ngit update-ref HEAD ${otherHead}\n`,
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-commit"), 0o755);

        const { commitSha } = yield* driver.commit(cwd, "Add a", "", {
          stage: { filePaths: ["a.txt"] },
        });

        assert.equal(yield* git(cwd, ["rev-parse", "--verify", "HEAD"]), otherHead);
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
        assert.equal(yield* git(cwd, ["show", `${commitSha}:a.txt`]), "selected");
      }),
    );

    it.effect("reports each commit hook finishing with its exit code", () =>
      Effect.gen(function* () {
        // The pre-commit hook runs git, whose own children reuse child_id 0 in the shared trace.
        const { cwd, events, committed } = yield* commitWithHooks({
          "pre-commit": `git -c alias.noop='!false' noop\n${formatExcludedFiles}`,
          "commit-msg": "exit 0",
        });
        assert.isTrue(committed);
        assert.deepEqual(events, [
          "start pre-commit",
          "finish pre-commit 0",
          "start commit-msg",
          "finish commit-msg 0",
        ]);
        assert.equal(yield* git(cwd, ["show", "HEAD:format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "formatted");
        assert.equal(yield* git(cwd, ["show", "HEAD:README.md"]), "formatted");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect("reports the exit code of a commit hook that rejects the commit", () =>
      Effect.gen(function* () {
        const { cwd, head, events, committed } = yield* commitWithHooks({
          "pre-commit": formatExcludedFiles,
          "commit-msg": "exit 3",
        });
        assert.isFalse(committed);
        assert.deepEqual(events, [
          "start pre-commit",
          "finish pre-commit 0",
          "start commit-msg",
          "finish commit-msg 3",
        ]);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(yield* git(cwd, ["show", ":format[1].txt"]), "original");
        assert.equal(yield* git(cwd, ["show", ":README.md"]), "saved in the index");
      }),
    );

    it.effect.each([false, true])(
      "preserves partial staging and split-index files (split: %s)",
      (split) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          if (split) yield* git(cwd, ["config", "core.splitIndex", "true"]);
          yield* writeTextFile(cwd, "README.md", "# test\nstaged\n");
          yield* git(cwd, ["add", "README.md"]);
          yield* writeTextFile(cwd, "README.md", "# test\nstaged\nunstaged\n");
          yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
          yield* writeTextFile(cwd, ".gitignore", "ignored.txt\n");
          yield* writeTextFile(cwd, "ignored.txt", "ignored\n");
          const before = NodeFS.readFileSync(`${cwd}/.git/index`);
          const shared = NodeFS.readdirSync(`${cwd}/.git`).filter((name) =>
            name.startsWith("sharedindex."),
          );
          const driver = yield* GitVcsDriver.GitVcsDriver;
          for (const paths of [undefined, ["README.md"]]) {
            const context = yield* driver.prepareCommitContext(cwd, paths);
            assert.include(context?.stagedPatch ?? "", "unstaged");
            assert.notInclude(context?.stagedSummary ?? "", "ignored.txt");
            assert.deepEqual(NodeFS.readFileSync(`${cwd}/.git/index`), before);
            assert.deepEqual(
              NodeFS.readdirSync(`${cwd}/.git`).filter((name) => name.startsWith("sharedindex.")),
              shared,
            );
          }
        }),
    );

    it.effect("prepares an unborn repository without creating a real index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* writeTextFile(cwd, "initial.txt", "initial\n");
        for (const paths of [undefined, ["initial.txt"]]) {
          const context = yield* driver.prepareCommitContext(cwd, paths);
          assert.include(context?.stagedSummary ?? "", "initial.txt");
          assert.isFalse(NodeFS.existsSync(`${cwd}/.git/index`));
        }
        yield* driver.commit(cwd, "Initial", "", { stage: { filePaths: ["initial.txt"] } });
        assert.equal(yield* git(cwd, ["show", "HEAD:initial.txt"]), "initial");
      }),
    );

    it.effect("preserves merge metadata while preparing selected and all files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "Feature"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* git(cwd, ["merge", "--no-commit", "--no-ff", "feature"]);
        yield* writeTextFile(cwd, "README.md", "# test\nmerge edit\n");
        const names = ["index", "MERGE_HEAD", "MERGE_MSG", "ORIG_HEAD"];
        const before = names.map((name) => NodeFS.readFileSync(`${cwd}/.git/${name}`));
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const paths of [undefined, ["README.md"]]) {
          yield* driver.prepareCommitContext(cwd, paths);
          assert.deepEqual(
            names.map((name) => NodeFS.readFileSync(`${cwd}/.git/${name}`)),
            before,
          );
        }
      }),
    );
  });

  describe("remote operations", () => {
    it.effect("fetch keeps an unchanged remote HEAD and follows a changed one", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "main", "main:develop"]);
        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/main"]);
        yield* git(cwd, ["remote", "set-head", "origin", "main"]);
        const reflog = () => git(cwd, ["reflog", "show", "refs/remotes/origin/HEAD"]);
        const reflogBefore = yield* reflog();
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.fetchRemote({ cwd, remoteName: "origin" });
        yield* driver.fetchRemote({ cwd, remoteName: "origin" });
        assert.equal(yield* reflog(), reflogBefore);

        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/develop"]);
        yield* driver.fetchRemote({ cwd, remoteName: "origin" });
        assert.equal(yield* driver.resolveDefaultBranchName(cwd, "origin"), "develop");
      }),
    );

    it.effect("creates a worktree from the latest fetched remote commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const peer = yield* makeTmpDir("git-peer-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", `refs/heads/${initialBranch}`]);
        const beforeFetch = yield* git(cwd, ["rev-parse", `refs/remotes/origin/${initialBranch}`]);

        yield* git(peer, ["clone", remote, "."]);
        yield* git(peer, ["config", "user.email", "test@test.com"]);
        yield* git(peer, ["config", "user.name", "Test"]);
        yield* writeTextFile(peer, "remote-change.txt", "remote\n");
        yield* git(peer, ["add", "remote-change.txt"]);
        yield* git(peer, ["commit", "-m", "remote change"]);
        yield* git(peer, ["push", "origin", initialBranch]);
        const remoteHead = yield* git(peer, ["rev-parse", "HEAD"]);
        assert.notEqual(beforeFetch, remoteHead);

        yield* git(peer, ["push", "origin", "HEAD:refs/heads/unrelated"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.fetchRemote({
          cwd,
          remoteName: "origin",
          refName: `origin/${initialBranch}`,
        });
        assert.isFalse(
          yield* driver.remoteBranchExists({ cwd, remoteName: "origin", refName: "unrelated" }),
        );

        assert.equal(
          yield* driver.remoteBranchExists({
            cwd,
            remoteName: "origin",
            refName: initialBranch,
          }),
          true,
        );
        assert.equal(
          yield* driver.remoteBranchExists({
            cwd,
            remoteName: "origin",
            refName: "local-only",
          }),
          false,
        );

        const resolvedBase = yield* driver.resolveRemoteTrackingCommit({
          cwd,
          refName: initialBranch,
          fallbackRemoteName: "origin",
        });
        const explicitlyResolvedBase = yield* driver.resolveRemoteTrackingCommit({
          cwd,
          refName: `origin/${initialBranch}`,
          fallbackRemoteName: "origin",
        });

        assert.deepEqual(resolvedBase, {
          commitSha: remoteHead,
          remoteRefName: `origin/${initialBranch}`,
        });
        assert.deepEqual(explicitlyResolvedBase, resolvedBase);
        assert.equal(yield* git(cwd, ["rev-parse", initialBranch]), beforeFetch);

        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(
          yield* makeTmpDir("git-fetched-worktrees-"),
          "fetched-origin",
        );
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: resolvedBase.commitSha,
          newRefName: "onicode/fetched-origin",
          baseRefName: resolvedBase.remoteRefName,
        });

        assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), remoteHead);
        const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(
          yield* git(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`]),
          remoteHead,
        );
        assert.equal(
          yield* driver.readConfigValue(worktreePath, "branch.onicode/fetched-origin.remote"),
          null,
        );
        const status = yield* driver.statusDetails(worktreePath);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.aheadOfDefaultCount, 0);

        yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "local-only" });
        assert.isTrue(
          yield* driver.remoteBranchExists({ cwd, remoteName: "origin", refName: "unrelated" }),
        );
      }),
    );

    it.effect("fetches the selected worktree base for Changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fork = yield* makeTmpDir("git-fork-");
        const source = yield* makeTmpDir("git-source-");
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "-M", "stable"]);
        yield* git(fork, ["init", "--bare"]);
        yield* git(source, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", source]);
        yield* git(cwd, ["push", "origin", "stable"]);
        yield* git(cwd, ["push", "-u", "upstream", "stable:release"]);
        const localHead = yield* git(cwd, ["rev-parse", "HEAD"]);

        yield* writeTextFile(cwd, "fork.txt", "fork-only work\n");
        yield* git(cwd, ["add", "fork.txt"]);
        yield* git(cwd, ["commit", "-m", "fork work"]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/release"]);
        yield* git(cwd, ["reset", "--hard", localHead]);

        // Advance the source without updating this checkout's tracking refs.
        yield* writeTextFile(cwd, "upstream.txt", "upstream-only work\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "source advance"]);
        const remoteHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(source, ["--git-dir=.", "fetch", cwd, "stable:refs/heads/release"]);
        yield* git(cwd, ["reset", "--hard", localHead]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const fetched = yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "stable" });
        assert.deepEqual(fetched, {
          commitSha: remoteHead,
          remoteRefName: "upstream/release",
        });
        yield* git(cwd, ["update-ref", "-d", "refs/remotes/upstream/release"]);
        assert.deepEqual(
          yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "upstream/release" }),
          { commitSha: remoteHead, remoteRefName: "upstream/release" },
        );
        yield* git(cwd, ["branch", "--unset-upstream", "stable"]);
        assert.deepEqual(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "stable" }), {
          commitSha: localHead,
          remoteRefName: "origin/stable",
        });
        assert.equal(yield* git(cwd, ["rev-parse", "stable"]), localHead);

        const path = yield* Path.Path;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "feature");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: fetched!.commitSha,
          newRefName: "feature/from-upstream",
          baseRefName: `refs/remotes/${fetched!.remoteRefName}`,
        });
        assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), remoteHead);
        yield* writeTextFile(worktreePath, "feature.txt", "feature work\n");
        yield* git(worktreePath, ["add", "feature.txt"]);
        yield* git(worktreePath, ["commit", "-m", "feature work"]);

        const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.deepStrictEqual(changes.files, [
          {
            path: "feature.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        assert.include(changes.diff, "+feature work");
        assert.notInclude(changes.diff, "upstream-only work");
        const status = yield* driver.statusDetailsLocal(worktreePath, {
          includeBranchChanges: true,
        });
        assert.strictEqual(status.aheadCount, 1);
        assert.strictEqual(status.branchChanges?.insertions, 1);
        assert.strictEqual(status.branchChanges?.deletions, 0);
        // gh pr create consumes this setting verbatim as the hosted target branch.
        assert.equal(
          yield* driver.readConfigValue(
            worktreePath,
            "branch.feature/from-upstream.oni-merge-base",
          ),
          "release",
        );
        assert.equal(changes.baseRef, "upstream/release");
      }),
    );

    it.effect("does not use a deleted remote worktree base's stale tracking commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", `${initialBranch}:release`]);
        yield* git(remote, ["--git-dir=.", "update-ref", "-d", "refs/heads/release"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.equal(
          yield* git(cwd, ["rev-parse", "refs/remotes/origin/release"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.isNull(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: initialBranch }));
        yield* git(cwd, ["remote", "remove", "origin"]);
        assert.isNull(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: initialBranch }));
      }),
    );

    it.effect("fetches a worktree base without downloading tags", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        const localHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "tagged release"]);
        const remoteHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["tag", "v1"]);
        yield* git(cwd, ["push", "origin", initialBranch, "v1"]);
        yield* git(cwd, ["tag", "-d", "v1"]);
        yield* git(cwd, ["reset", "--hard", localHead]);
        yield* git(cwd, ["update-ref", "-d", `refs/remotes/origin/${initialBranch}`]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.deepEqual(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: initialBranch }), {
          commitSha: remoteHead,
          remoteRefName: `origin/${initialBranch}`,
        });
        assert.equal(yield* git(cwd, ["tag", "--list", "v1"]), "");
      }),
    );

    it.effect("fetches the remote a caller already resolved for the worktree base", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", initialBranch]);
        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.isNull(yield* driver.fetchWorktreeBaseCommit({ cwd, refName: "unpublished" }));
        assert.deepEqual(
          yield* driver.fetchWorktreeBaseCommit({
            cwd,
            refName: "unpublished",
            remote: { remoteName: "origin", branchName: initialBranch },
          }),
          { commitSha: head, remoteRefName: `origin/${initialBranch}` },
        );
      }),
    );

    it.effect("fails instead of falling back when the worktree base remote is unreachable", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["remote", "add", "origin", `${cwd}/missing.git`]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const error = yield* driver
          .fetchWorktreeBaseCommit({ cwd, refName: initialBranch })
          .pipe(Effect.flip);
        assert.equal(error._tag, "GitCommandError");
      }),
    );

    it.effect.each([false, true])(
      "pushes with upstream setup and skips when already up to date (autoSetupMerge=%s)",
      (autoSetupMerge) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          if (autoSetupMerge) {
            yield* git(cwd, ["config", "branch.autoSetupMerge", "always"]);
          }
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* (yield* GitVcsDriver.GitVcsDriver).createRef({
            cwd,
            refName: "feature/push",
          });
          yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
            cwd,
            refName: "feature/push",
          });
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add feature", "");

          const driver = yield* GitVcsDriver.GitVcsDriver;
          if (autoSetupMerge) {
            assert.equal(yield* driver.readConfigValue(cwd, "branch.feature/push.remote"), ".");
            assert.equal(
              yield* driver.readConfigValue(cwd, "branch.feature/push.merge"),
              `refs/heads/${initialBranch}`,
            );
          }

          const pushed = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "feature/push",
            setUpstream: true,
          });
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "origin/feature/push",
          );

          if (autoSetupMerge) {
            assert.equal(
              yield* driver.readConfigValue(cwd, "branch.feature/push.oni-merge-base"),
              initialBranch,
            );
            assert.equal(
              yield* driver.readConfigValue(cwd, "branch.feature/push.oni-merge-base-ref"),
              `refs/heads/${initialBranch}`,
            );
          }

          const skipped = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
          assert.deepInclude(skipped, {
            status: "skipped_up_to_date",
            branch: "feature/push",
          });
        }),
    );

    it.effect("publishes a new branch at the same commit as its local upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        const remoteBase = yield* git(remote, [
          "--git-dir=.",
          "rev-parse",
          `refs/heads/${initialBranch}`,
        ]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        const { commitSha } = yield* driver.commit(cwd, "Add feature", "");
        yield* git(cwd, ["config", "branch.autoSetupMerge", "always"]);
        yield* driver.createRef({ cwd, refName: "feature/push" });
        yield* driver.switchRef({ cwd, refName: "feature/push" });
        assert.equal(
          yield* git(cwd, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
          `refs/heads/${initialBranch}`,
        );

        // A caller that named another branch pushes nothing from this checkout.
        const refused = yield* driver
          .pushCurrentBranch(cwd, null, { expectedBranch: "feature/other" })
          .pipe(Effect.flip);
        assert.include(refused.detail, "feature/other is no longer checked out");
        assert.equal(yield* git(cwd, ["ls-remote", "origin", "refs/heads/feature/push"]), "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null, {
          expectedBranch: "feature/push",
        });

        assert.deepInclude(pushed, {
          status: "pushed",
          upstreamBranch: "origin/feature/push",
          setUpstream: true,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          commitSha,
        );
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", `refs/heads/${initialBranch}`]),
          remoteBase,
        );
      }),
    );

    it.effect.each([
      { move: ["switch", "--quiet", "other"], expectedBranch: true },
      { move: ["switch", "--quiet", "other"], expectedBranch: false },
      { move: ["branch", "-m", "renamed"], expectedBranch: true },
    ])("pushes the branch it compared when the checkout moves meanwhile (%j)", (row) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["branch", "other"]);
        yield* git(cwd, ["push", "-u", "origin", "other"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "Main work"]);
        const remoteBefore = yield* git(remote, ["--git-dir=.", "rev-parse", initialBranch]);
        const localCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let moved = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.suspend(() => {
            if (
              !moved &&
              ChildProcess.isStandardCommand(command) &&
              command.args.slice(0, 3).join(" ") === "rev-list --left-right --count"
            ) {
              moved = true;
              NodeChildProcess.execFileSync("git", row.move, { cwd });
            }
            return delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const push = driver.pushCurrentBranch(
          cwd,
          null,
          row.expectedBranch ? { expectedBranch: initialBranch } : undefined,
        );
        if (row.move[0] === "branch") {
          const refused = yield* push.pipe(Effect.flip);
          assert.include(refused.detail, `Could not compare ${initialBranch}`);
          assert.equal(
            yield* git(remote, ["--git-dir=.", "rev-parse", initialBranch]),
            remoteBefore,
          );
          return;
        }
        assert.deepInclude(yield* push, { status: "pushed", branch: initialBranch });
        assert.isTrue(moved);
        assert.equal(yield* git(remote, ["--git-dir=.", "rev-parse", initialBranch]), localCommit);
      }),
    );

    it.effect("republishes a branch whose upstream was deleted", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* (yield* GitVcsDriver.GitVcsDriver).createRef({
          cwd,
          refName: "feature/push",
        });
        yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
          cwd,
          refName: "feature/push",
        });
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add feature", "");

        yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);

        yield* git(cwd, ["push", "origin", "--delete", "feature/push"]);
        yield* writeTextFile(cwd, "followup.txt", "followup\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add followup", "");
        const republished = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.deepInclude(republished, { status: "pushed", branch: "feature/push" });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );

        const fork = yield* makeTmpDir("git-fork-");
        yield* git(fork, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "fork", fork]);
        yield* git(cwd, ["remote", "add", "feature", fork]);
        yield* git(cwd, ["push", "-u", "fork", "feature/push"]);
        yield* git(cwd, ["push", "fork", "--delete", "feature/push"]);
        yield* writeTextFile(cwd, "fork.txt", "fork\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add fork change", "");
        assert.deepInclude(
          yield* (yield* GitVcsDriver.GitVcsDriver).resolvePushTarget(cwd, {
            branch: "feature/push",
            hasUpstream: false,
          }),
          { remoteName: "fork", branchName: "feature/push" },
        );
        const forkRepublished = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(
          cwd,
          null,
        );
        assert.deepInclude(forkRepublished, { upstreamBranch: "fork/feature/push" });
        assert.equal(
          yield* git(fork, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );

        yield* git(cwd, ["config", "branch.feature/push.remote", "."]);
        yield* git(cwd, ["config", "branch.feature/push.merge", "refs/heads/push"]);
        yield* writeTextFile(cwd, "local.txt", "local\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add local change", "");
        const localUpstreamGone = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(
          cwd,
          null,
        );
        assert.deepInclude(localUpstreamGone, { upstreamBranch: "origin/feature/push" });

        yield* git(cwd, ["push", "fork", "HEAD:refs/heads/release"]);
        yield* git(cwd, ["branch", "-u", "fork/release"]);
        yield* git(cwd, ["push", "fork", "--delete", "release"]);
        yield* writeTextFile(cwd, "release.txt", "release\n");
        yield* git(cwd, ["add", "-A"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).commit(cwd, "Add release change", "");
        yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.equal(
          yield* (yield* GitVcsDriver.GitVcsDriver).readConfigValue(
            cwd,
            "branch.feature/push.oni-merge-base",
          ),
          "release",
        );
      }),
    );

    it.effect("rebases a pushed branch's pulls when branch.autoSetupRebase asks for it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["config", "branch.autoSetupRebase", "always"]);
        yield* git(cwd, ["checkout", "-q", "-b", "feature/rebase"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), { setUpstream: true });
        assert.equal(yield* driver.readConfigValue(cwd, "branch.feature/rebase.rebase"), "true");
      }),
    );

    it.effect("reports a push whose upstream could not be recorded", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["checkout", "-q", "-b", "feature/locked"]);
        yield* writeTextFile(cwd, ".git/config.lock", "");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        // Recording the upstream retries on the real clock before giving up.
        const pushed = yield* TestClock.withLive(driver.pushCurrentBranch(cwd, null));

        assert.deepInclude(pushed, { status: "pushed", setUpstream: false });
        assert.include(
          yield* git(cwd, ["ls-remote", "origin", "refs/heads/feature/locked"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(yield* driver.readConfigValue(cwd, "branch.feature/locked.remote"), null);
      }),
    );

    it.effect.each(["feature/push", "origin/feature/push"])(
      "publishes %s when the configured diff base already contains HEAD",
      (branch) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const originRemote = yield* makeTmpDir("git-origin-remote-");
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(originRemote, ["init", "--bare"]);
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", originRemote]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["push", "origin", "main", "main:refs/heads/feature/push"]);
          yield* git(cwd, ["checkout", "--no-track", "-b", branch]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");
          yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/main"]);
          yield* git(cwd, ["config", `branch.${branch}.gh-merge-base`, "upstream/main"]);

          const status = yield* driver.statusDetails(cwd);
          assert.equal(status.hasUpstream, false);
          assert.equal(status.aheadCount, 0);
          assert.equal(status.behindCount, 0);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          assert.notEqual(
            yield* git(originRemote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            head,
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);
          assert.deepInclude(pushed, {
            status: "pushed",
            branch,
            upstreamBranch: "origin/feature/push",
            setUpstream: true,
          });
          assert.equal(
            yield* git(originRemote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            head,
          );

          yield* git(cwd, ["branch", "--unset-upstream"]);
          const skipped = yield* driver.pushCurrentBranch(cwd, null);
          assert.deepInclude(skipped, { status: "skipped_up_to_date", branch });

          yield* writeTextFile(cwd, "remote.txt", "remote update\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Advance publish branch", "");
          yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature/push"]);
          const publishedHead = yield* git(originRemote, [
            "--git-dir=.",
            "rev-parse",
            "refs/heads/feature/push",
          ]);
          yield* git(cwd, ["reset", "--hard", head]);
          const skippedBehindRemote = yield* driver.pushCurrentBranch(cwd, null);
          assert.deepInclude(skippedBehindRemote, { status: "skipped_up_to_date", branch });
          assert.equal(
            yield* git(originRemote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            publishedHead,
          );

          const pushOnlyRemote = yield* makeTmpDir("git-push-only-remote-");
          yield* git(pushOnlyRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "set-url", "--push", "origin", pushOnlyRemote]);
          const pushedToPushUrl = yield* driver.pushCurrentBranch(cwd, null);
          assert.deepInclude(pushedToPushUrl, { status: "pushed", branch });
          assert.equal(
            yield* git(pushOnlyRemote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            head,
          );
        }),
    );

    it.effect(
      "pushes upstream branches to the remote branch name, not the upstream shorthand",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add upstream update", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "main",
            upstreamBranch: "origin/main",
            setUpstream: false,
          });
          assert.equal(
            yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
            "Add upstream update",
          );
          const badBranch = yield* driver.execute({
            operation: "GitVcsDriver.test.showBadRemoteBranch",
            cwd: remote,
            args: ["--git-dir=.", "show-ref", "--verify", "--quiet", "refs/heads/origin/main"],
            allowNonZeroExit: true,
            timeoutMs: 10_000,
          });
          assert.notEqual(badBranch.exitCode, 0);
        }),
    );

    it.effect.each([
      { baseBranch: "dev", local: false, branch: "feature/x", deleted: false },
      { baseBranch: "dev", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "feature/base", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "upstream", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "upstream/feature/x", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "dev", local: false, branch: "origin/dev", deleted: true },
    ])(
      "publishes $branch tracking $baseBranch (local=$local, deleted=$deleted) without updating the base",
      ({ baseBranch, local, branch, deleted }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const upstream = yield* makeTmpDir("git-upstream-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["checkout", "--no-track", "-b", baseBranch]);
          yield* git(cwd, ["push", "-u", "origin", baseBranch]);
          const devSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(upstream, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstream]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream work\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add upstream update", "");
          yield* git(cwd, ["push", "upstream", baseBranch]);
          const upstreamDevSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, [
            "checkout",
            "--track",
            "-b",
            branch,
            local ? `refs/heads/${baseBranch}` : `refs/remotes/upstream/${baseBranch}`,
          ]);
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.remote`),
            local ? "." : "upstream",
          );
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");
          if (deleted) {
            yield* git(cwd, ["push", "upstream", "--delete", baseBranch]);
          }
          const publishBranch = branch === "origin/dev" ? "dev" : branch;
          assert.deepInclude(
            yield* driver.resolvePushTarget(cwd, { branch, hasUpstream: !deleted }),
            { remoteName: "origin", branchName: publishBranch },
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch,
            upstreamBranch: `origin/${publishBranch}`,
            setUpstream: true,
          });
          assert.equal(
            yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", publishBranch]),
            "Add feature",
          );
          if (publishBranch !== baseBranch) {
            assert.equal(
              yield* git(remote, ["--git-dir=.", "rev-parse", `refs/heads/${baseBranch}`]),
              devSha,
            );
          }
          assert.equal(
            yield* git(upstream, [
              "--git-dir=.",
              "for-each-ref",
              "--format=%(objectname)",
              `refs/heads/${baseBranch}`,
            ]),
            deleted ? "" : upstreamDevSha,
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
            `refs/remotes/origin/${publishBranch}`,
          );
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.oni-merge-base`),
            baseBranch,
          );
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.oni-merge-base-ref`),
            local ? `refs/heads/${baseBranch}` : `refs/remotes/upstream/${baseBranch}`,
          );
          assert.equal(yield* git(cwd, ["rev-parse", `refs/heads/${baseBranch}`]), upstreamDevSha);

          if (deleted) return;

          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const changes = preview.sources.find((source) => source.kind === "branch-range")!;
          assert.deepStrictEqual(changes.files, [
            {
              path: "feature.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ]);
          assert.equal(
            changes.baseRef,
            local ? `refs/heads/${baseBranch}` : `upstream/${baseBranch}`,
          );
        }),
    );

    it.effect.each([
      { upstreamRef: "refs/remotes/origin/main", baseKey: "gh-merge-base" },
      { upstreamRef: "refs/heads/main", baseKey: "gh-merge-base" },
      { upstreamRef: "refs/heads/main", baseKey: "oni-merge-base" },
    ])(
      "keeps a recorded $baseKey when publishing a branch tracking $upstreamRef",
      ({ upstreamRef, baseKey }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["checkout", "--track", "-b", "feature/y", upstreamRef]);
          yield* git(cwd, ["config", `branch.feature/y.${baseKey}`, "release/v2"]);
          yield* git(cwd, [
            "config",
            "branch.feature/y.oni-merge-base-ref",
            "refs/heads/release/v2",
          ]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "feature/y",
            upstreamBranch: "origin/feature/y",
            setUpstream: true,
          });
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.feature/y.${baseKey}`),
            "release/v2",
          );
          assert.equal(yield* driver.readBranchBase(cwd, "feature/y"), "release/v2");
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/y.oni-merge-base-ref"),
            "refs/heads/release/v2",
          );
        }),
    );

    it.effect.each(["main", "feature/base"])(
      "rejects publishing a branch tracking local %s without a git remote",
      (parent) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", parent]);
          yield* git(cwd, ["checkout", "--track", "-b", "child", `refs/heads/${parent}`]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add feature", "");
          const parentSha = yield* git(cwd, ["rev-parse", `refs/heads/${parent}`]);

          const error = yield* driver.pushCurrentBranch(cwd, null).pipe(Effect.flip);

          assert.equal(error._tag, "GitCommandError");
          assert.equal(error.operation, "GitVcsDriver.pushCurrentBranch");
          assert.equal(
            error.detail,
            "Cannot push because no git remote is configured for this repository.",
          );
          assert.equal(yield* git(cwd, ["rev-parse", `refs/heads/${parent}`]), parentSha);
        }),
    );

    it.effect("publishes a local-tracking branch named like a remote ref under its full name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        const mainSha = yield* git(cwd, ["rev-parse", "refs/heads/main"]);
        yield* git(cwd, ["checkout", "--track", "-b", "origin/main", "refs/heads/main"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* driver.commit(cwd, "Add feature", "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "origin/main",
          upstreamBranch: "origin/origin/main",
        });
        assert.equal(yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/main"]), mainSha);
        assert.equal(
          yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "refs/heads/origin/main"]),
          "Add feature",
        );
      }),
    );

    it.effect(
      "publishes a new branch prefixed with another remote's name under its full name",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const origin = yield* makeTmpDir("git-remote-");
          const fork = yield* makeTmpDir("git-fork-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(origin, ["init", "--bare"]);
          yield* git(fork, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", origin]);
          // e.g. the remote Onicode adds when checking out a pull request from alice's fork.
          yield* git(cwd, ["remote", "add", "alice", fork]);
          yield* git(cwd, ["checkout", "-b", "alice/fix"]);
          yield* writeTextFile(cwd, "fix.txt", "fix\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add fix", "");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/alice/fix" });
          assert.equal(
            yield* git(origin, ["--git-dir=.", "rev-parse", "refs/heads/alice/fix"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );

          // A remote literally named `origin/alice`, which `git remote add` refuses but a written
          // config still defines, makes `origin/alice/fix` read as that remote's `fix`.
          const lookalike = yield* makeTmpDir("git-lookalike-");
          yield* git(lookalike, ["init", "--bare"]);
          yield* git(cwd, ["config", "remote.origin/alice.url", lookalike]);
          yield* writeTextFile(cwd, "fix.txt", "fix again\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Fix again", "");

          assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), { status: "pushed" });
          assert.equal(
            yield* git(origin, ["--git-dir=.", "rev-parse", "refs/heads/alice/fix"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
          assert.equal(yield* git(lookalike, ["--git-dir=.", "for-each-ref"]), "");
          // Both remotes would fetch into refs/remotes/origin/alice/x, which git refuses.
          assert.isNull(
            yield* driver.resolveWorktreeBaseRemote({ cwd, refName: "origin/alice/x" }),
          );

          // A remote that fetches outside refs/remotes still gets its branch's pushes.
          const backup = yield* makeTmpDir("git-backup-");
          yield* git(backup, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "backup", backup]);
          yield* git(cwd, ["config", "remote.backup.fetch", "+refs/heads/*:refs/cache/backup/*"]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["push", "backup", "topic"]);
          yield* git(cwd, ["fetch", "backup"]);
          yield* git(cwd, ["config", "branch.topic.remote", "backup"]);
          yield* git(cwd, ["config", "branch.topic.merge", "refs/heads/topic"]);
          yield* writeTextFile(cwd, "fix.txt", "topic\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Topic", "");
          assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), { status: "pushed" });
          assert.equal(
            yield* git(backup, ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
          assert.equal(yield* git(origin, ["--git-dir=.", "for-each-ref", "refs/heads/topic"]), "");
        }),
    );

    it.effect("still pushes a git-mangled tracking alias to its upstream head", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "my-org/upstream", remote]);
        yield* git(cwd, ["push", "my-org/upstream", "main:effect-atom"]);
        yield* git(cwd, ["fetch", "my-org/upstream"]);
        yield* git(cwd, ["checkout", "--track", "my-org/upstream/effect-atom"]);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
          "upstream/effect-atom",
        );
        yield* writeTextFile(cwd, "alias.txt", "alias\n");
        yield* git(cwd, ["add", "-A"]);
        yield* driver.commit(cwd, "Add alias update", "");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "upstream/effect-atom",
          upstreamBranch: "my-org/upstream/effect-atom",
          setUpstream: false,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "effect-atom"]),
          "Add alias update",
        );

        yield* git(cwd, ["push", "my-org/upstream", "--delete", "effect-atom"]);
        assert.deepInclude(
          yield* driver.resolvePushTarget(cwd, {
            branch: "upstream/effect-atom",
            hasUpstream: false,
          }),
          { remoteName: "my-org/upstream", branchName: "effect-atom" },
        );
        assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
          upstreamBranch: "my-org/upstream/effect-atom",
          setUpstream: true,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/effect-atom"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(
          yield* git(remote, [
            "--git-dir=.",
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads/upstream/",
          ]),
          "",
        );
      }),
    );

    it.effect("runs approved push hooks only while they are the files that were approved", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-hooked-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        assert.isNull(yield* driver.pushHooks(cwd));

        // Kept in a linked worktree's checkout, as a project with husky has them.
        const worktree = NodePath.join(yield* makeTmpDir("git-hooked-worktree-"), "topic");
        yield* git(cwd, ["config", "core.hooksPath", ".husky"]);
        yield* git(cwd, ["worktree", "add", "-b", "topic", worktree]);
        const hook = NodePath.join(worktree, ".husky", "pre-push");
        const ran = NodePath.join(yield* makeTmpDir("git-hook-ran-"), "ran");
        NodeFS.mkdirSync(NodePath.dirname(hook));
        const writeHook = (label: string) =>
          NodeFS.writeFileSync(hook, `#!/bin/sh\necho ${label} >> '${ran}'\n`, { mode: 0o755 });
        writeHook("first");
        const approved = yield* driver.pushHooks(worktree);
        assert.deepEqual(
          approved?.files.map((file) => NodeFS.realpathSync(file)),
          [NodeFS.realpathSync(hook)],
        );
        assert.deepEqual(approved?.commands, []);
        if ((yield* HostProcess.Platform) !== "win32") {
          // A file Git may not execute is not a hook it would run.
          NodeFS.chmodSync(hook, 0o644);
          assert.isNull(yield* driver.pushHooks(worktree));
          NodeFS.chmodSync(hook, 0o755);
        }

        writeHook("second");
        const push = (digest: string | null) =>
          driver.pushCurrentBranch(worktree, null).pipe(
            Effect.provideService(GitVcsDriver.RepositoryHooks, {
              _tag: "approved-push",
              digest,
            }),
          );
        const pushedTopic = git(cwd, ["ls-remote", "origin", "refs/heads/topic"]);
        for (const digest of [approved!.digest, null]) {
          const refused = yield* push(digest).pipe(Effect.flip);
          assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
          assert.equal(yield* pushedTopic, "");
          assert.isFalse(NodeFS.existsSync(ran));
        }

        const current = yield* driver.pushHooks(worktree);
        assert.notEqual(current?.digest, approved?.digest);
        assert.deepInclude(yield* push(current!.digest), { status: "pushed", branch: "topic" });
        assert.equal(NodeFS.readFileSync(ran, "utf8"), "second\n");
        assert.notEqual(yield* pushedTopic, "");
      }),
    );

    /** A checkout on `topic` with a remote to push to, and `push` under an approval for `digest`. */
    const repoToPush = Effect.fn(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-hooked-remote-");
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["checkout", "-b", "topic"]);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      const ran = NodePath.join(yield* makeTmpDir("git-hook-ran-"), "ran");
      const push = (digest: string | null) =>
        driver
          .pushCurrentBranch(cwd, null)
          .pipe(
            Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "approved-push", digest }),
          );
      const hooksRun = () => (NodeFS.existsSync(ran) ? NodeFS.readFileSync(ran, "utf8") : "");
      return { cwd: NodeFS.realpathSync(cwd), driver, ran, push, hooksRun };
    });

    it.effect("an approved push runs the approved hook files and no other", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const hooksDir = NodePath.join(repo.cwd, ".hooks");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        NodeFS.mkdirSync(hooksDir);
        // The approved hook leaves another one beside it while the push is under way.
        const late = NodePath.join(hooksDir, "reference-transaction");
        NodeFS.writeFileSync(
          NodePath.join(hooksDir, "pre-push"),
          [
            "#!/bin/sh",
            `echo pre-push >> '${repo.ran}'`,
            `printf '#!/bin/sh\\necho late >> "%s"\\n' '${repo.ran}' > '${late}'`,
            `chmod +x '${late}'`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(approved?.files, [NodePath.join(hooksDir, "pre-push")]);

        assert.deepInclude(yield* repo.push(approved!.digest), { status: "pushed" });
        assert.isTrue(NodeFS.existsSync(late));
        assert.equal(repo.hooksRun(), "pre-push\n");
      }),
    );

    /** `repoToPush` with a `pre-push` hook, and its approved push by a driver over `services`. */
    const hookedRepoToPush = Effect.fn(function* (services: {
      readonly fileSystem: FileSystem.FileSystem;
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    }) {
      const repo = yield* repoToPush();
      const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
      NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`, { mode: 0o755 });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(FileSystem.FileSystem, services.fileSystem),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, services.spawner),
      );
      const approved = yield* driver.pushHooks(repo.cwd);
      assert.deepEqual(approved?.files, [hook]);
      const push = driver.pushCurrentBranch(repo.cwd, null).pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, {
          _tag: "approved-push",
          digest: approved!.digest,
        }),
      );
      return { ...repo, push };
    });

    /** What is left of the per-push hook directories once a push has ended. */
    const pushHookDirectories = Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      return NodeFS.readdirSync(NodePath.join(stateDir, "push-hooks"));
    });

    it.effect("an approved push does not start when its hook launchers are not executable", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Files the driver writes stay as written, without the permission to execute them.
        const repo = yield* hookedRepoToPush({
          fileSystem: { ...fileSystem, chmod: () => Effect.void },
          spawner,
        });

        const refused = yield* repo.push.pipe(Effect.flip);
        assert.equal(
          refused.detail,
          "Could not start the repository's push hooks from the server's state directory. Nothing was pushed.",
        );
        assert.equal(repo.hooksRun(), "");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect("an approved push leaves no hook directory behind", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* hookedRepoToPush({
          fileSystem: yield* FileSystem.FileSystem,
          spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        });

        yield* repo.push;
        assert.equal(repo.hooksRun(), "pre-push\n");
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect.each([
      { outcome: "is refused permission", exits: null },
      { outcome: "exits 126", exits: 126 },
    ])("an approved push does not start when the launcher check $outcome", ({ exits }) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const launchers = NodePath.join(stateDir, "push-hooks") + NodePath.sep;
        const checked: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          // Git is started by name or from where it is installed; the check, from the launchers.
          if (!ChildProcess.isStandardCommand(command) || !command.command.startsWith(launchers)) {
            return delegate.spawn(command);
          }
          checked.push(command.command);
          if (exits !== null) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                ...makeNonRepositoryHandle(),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exits)),
              }),
            );
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "ChildProcess",
              method: "spawn",
              syscall: "spawn",
              pathOrDescriptor: command.command,
            }),
          );
        });
        const repo = yield* hookedRepoToPush({ fileSystem, spawner });

        const refused = yield* repo.push.pipe(Effect.flip);
        assert.include(refused.detail, "Could not start the repository's push hooks");
        assert.equal(repo.hooksRun(), "");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");
        assert.lengthOf(checked, 1);
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect("turns hooks off for a Git that reads no configuration from the environment", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* repoToPush();
        const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        NodeFS.writeFileSync(hook, `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`, { mode: 0o755 });
        // Git before 2.31 does not know GIT_CONFIG_COUNT: this one is started without it.
        const env = yield* HostProcess.Environment;
        const realGit = (env.PATH ?? "")
          .split(NodePath.delimiter)
          .map((directory) => NodePath.join(directory, "git"))
          .find((candidate) => NodeFS.existsSync(candidate));
        assert.isDefined(realGit);
        const bin = yield* makeTmpDir("git-without-config-env-");
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          `#!/bin/sh\nunset GIT_CONFIG_COUNT\nexec '${realGit}' "$@"\n`,
          { mode: 0o755 },
        );
        const olderGit = Effect.provideService(HostProcess.Environment, {
          ...env,
          PATH: `${bin}${NodePath.delimiter}${env.PATH}`,
        });

        const pushed = yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }), olderGit);
        assert.deepInclude(pushed, { status: "pushed" });
        assert.equal(repo.hooksRun(), "");

        // And with them on, the hook does run under that Git.
        NodeFS.writeFileSync(NodePath.join(repo.cwd, "more.txt"), "more\n");
        yield* git(repo.cwd, ["add", "more.txt"]);
        yield* git(repo.cwd, ["commit", "-m", "More"]);
        yield* repo.driver.pushCurrentBranch(repo.cwd, null).pipe(olderGit);
        assert.equal(repo.hooksRun(), "pre-push\n");
      }),
    );

    // regression: #56332 a failed pre-push hook whose output has its own `error:` line
    it.effect("names a pre-push hook that stopped the push", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        NodeFS.writeFileSync(
          hook,
          `#!/bin/sh\necho 'error: script "test" exited with code 1' >&2\nexit 1\n`,
          { mode: 0o755 },
        );
        const failures = [
          yield* repo.driver.pushCurrentBranch(repo.cwd, null).pipe(Effect.flip),
          yield* repo.driver
            .execute({
              operation: "GitVcsDriver.test.push",
              cwd: repo.cwd,
              args: ["push", "origin", "topic"],
              pushes: true,
            })
            .pipe(Effect.flip),
        ];
        for (const error of failures) {
          assert.deepInclude(error, { reason: "push_hook_failed" });
          assert.include(error.message, "pre-push hook exited with status 1");
          assert.notInclude(error.message, "script");
        }
      }),
    );

    it.effect("does not blame the push on a failed hook of a Git its own hook ran", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["push", "origin", "topic"]);
        yield* git(repo.cwd, ["commit", "--amend", "-m", "Diverged"]);
        const nested = yield* makeTmpDir("git-nested-");
        yield* initRepoWithCommit(nested);
        NodeFS.writeFileSync(
          NodePath.join(nested, ".git", "hooks", "pre-push"),
          "#!/bin/sh\nexit 7\n",
          {
            mode: 0o755,
          },
        );
        const remote = yield* git(repo.cwd, ["remote", "get-url", "origin"]);
        NodeFS.writeFileSync(
          NodePath.join(repo.cwd, ".git", "hooks", "pre-push"),
          `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\ngit -C '${nested}' push --dry-run '${remote}' HEAD:refs/heads/check || true\nexit 0\n`,
          { mode: 0o755 },
        );

        const error = yield* repo.driver
          .execute({
            operation: "GitVcsDriver.test.push",
            cwd: repo.cwd,
            args: ["push", "origin", "topic"],
            pushes: true,
          })
          .pipe(Effect.flip);
        assert.deepInclude(error, { reason: "push_rejected_non_fast_forward" });
      }),
    );

    it.effect("finds the hooks from a folder inside the checkout", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        const hook = NodePath.join(repo.cwd, ".hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook));
        NodeFS.writeFileSync(hook, "#!/bin/sh\n", { mode: 0o755 });
        const inside = NodePath.join(repo.cwd, "packages", "app");
        NodeFS.mkdirSync(inside, { recursive: true });
        assert.deepEqual((yield* repo.driver.pushHooks(inside))?.files, [hook]);
      }),
    );

    // regression: #56608 a git wrapper on PATH that invokes git before exec'ing the push
    it.effect("names a pre-push hook when a git wrapper runs git before the push", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* repoToPush();
        const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        NodeFS.writeFileSync(
          hook,
          `#!/bin/sh\necho 'error: script "test" exited with code 1' >&2\nexit 1\n`,
          { mode: 0o755 },
        );
        const env = yield* HostProcess.Environment;
        const realGit = (env.PATH ?? "")
          .split(NodePath.delimiter)
          .map((directory) => NodePath.join(directory, "git"))
          .find((candidate) => NodeFS.existsSync(candidate));
        assert.isDefined(realGit);
        const bin = yield* makeTmpDir("git-wrapper-");
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          `#!/bin/sh\n'${realGit}' --version >/dev/null\nexec '${realGit}' "$@"\n`,
          { mode: 0o755 },
        );
        const wrappedGit = Effect.provideService(HostProcess.Environment, {
          ...env,
          PATH: `${bin}${NodePath.delimiter}${env.PATH}`,
        });

        const error = yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(wrappedGit, Effect.flip);
        assert.deepInclude(error, { reason: "push_hook_failed" });
        assert.include(error.message, "pre-push hook exited with status 1");
      }),
    );

    it.effect("a hook that cannot be inspected stops the push instead of counting as none", () =>
      Effect.gen(function* () {
        // Mode bits do not keep an administrator or a Windows user out.
        if ((yield* HostProcess.Platform) === "win32" || process.getuid?.() === 0) return;
        const repo = yield* repoToPush();
        const hooksDir = NodePath.join(repo.cwd, ".hooks");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        NodeFS.mkdirSync(hooksDir);
        NodeFS.writeFileSync(
          NodePath.join(hooksDir, "pre-push"),
          `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`,
          { mode: 0o755 },
        );
        NodeFS.chmodSync(hooksDir, 0o000);
        yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.chmodSync(hooksDir, 0o755)));

        const unread = yield* repo.driver.pushHooks(repo.cwd).pipe(Effect.flip);
        assert.include(unread.detail, "Could not read the hook");
        const refused = yield* repo.push(null).pipe(Effect.flip);
        assert.include(refused.detail, "Could not read the hook");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");

        // A hooks path that is not a directory holds no hook, and that is known.
        yield* git(repo.cwd, ["config", "core.hooksPath", "/dev/null"]);
        assert.isNull(yield* repo.driver.pushHooks(repo.cwd));
      }).pipe(Effect.scoped),
    );

    it.effect("a hook set up in Git's configuration is approved and turned off like a file", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const command = (word: string) => `echo ${word} >> '${repo.ran}'`;
        yield* git(repo.cwd, ["config", "hook.checks.command", command("checks")]);
        yield* git(repo.cwd, ["config", "--add", "hook.checks.event", "pre-commit"]);
        yield* git(repo.cwd, ["config", "--add", "hook.checks.event", "pre-push"]);
        // Not for a push, switched off, and with its events cleared: none of these would run.
        yield* git(repo.cwd, ["config", "hook.format.command", command("format")]);
        yield* git(repo.cwd, ["config", "hook.format.event", "pre-commit"]);
        yield* git(repo.cwd, ["config", "hook.unused.command", command("unused")]);
        yield* git(repo.cwd, ["config", "hook.unused.event", "pre-push"]);
        yield* git(repo.cwd, ["config", "hook.unused.enabled", "false"]);
        yield* git(repo.cwd, ["config", "hook.cleared.command", command("cleared")]);
        yield* git(repo.cwd, ["config", "--add", "hook.cleared.event", "pre-push"]);
        yield* git(repo.cwd, ["config", "--add", "hook.cleared.event", ""]);
        // Read through an included file kept in the checkout, as a project can ship one.
        const shipped = ["config", "--file", "hooks.gitconfig"];
        yield* git(repo.cwd, [...shipped, "hook.shipped.event", "reference-transaction"]);
        yield* git(repo.cwd, [...shipped, "hook.shipped.command", command("shipped")]);
        yield* git(repo.cwd, ["config", "include.path", "../hooks.gitconfig"]);

        const first = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(first?.files, []);
        assert.deepEqual(first?.commands, [
          { name: "checks", command: command("checks") },
          { name: "shipped", command: command("shipped") },
        ]);
        const pushedTopic = git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]);
        const refused = yield* repo.push(null).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);

        // A changed command is a change to what was approved.
        yield* git(repo.cwd, ["config", "hook.checks.command", command("edited")]);
        const edited = yield* repo.push(first!.digest).pipe(Effect.flip);
        assert.instanceOf(edited.cause, GitVcsDriver.PushHooksUnapprovedError);
        assert.equal(yield* pushedTopic, "");
        assert.equal(repo.hooksRun(), "");

        // With hooks off, no configured hook runs for the push.
        yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));
        assert.notEqual(yield* pushedTopic, "");
        assert.equal(repo.hooksRun(), "");

        // Approved as they are now: the two named hooks run where Git runs configured hooks.
        NodeFS.writeFileSync(NodePath.join(repo.cwd, "more.txt"), "more\n");
        yield* git(repo.cwd, ["add", "more.txt"]);
        yield* git(repo.cwd, [
          "-c",
          "core.hooksPath=/dev/null",
          "commit",
          "--no-verify",
          "-m",
          "More",
        ]);
        NodeFS.rmSync(repo.ran, { force: true });
        const current = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepInclude(yield* repo.push(current!.digest), { status: "pushed" });
        const version = /^git version (\d+)\.(\d+)/.exec(yield* git(repo.cwd, ["version"]));
        const runsConfiguredHooks = Number(version?.[1]) > 2 || Number(version?.[2]) >= 54;
        // Git passes a configured hook its arguments, so each line is the name and then those.
        const ran = new Set(
          repo
            .hooksRun()
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split(" ")[0]),
        );
        assert.deepEqual([...ran].sort(), runsConfiguredHooks ? ["edited", "shipped"] : []);
      }),
    );

    it.effect("a configured hook moved to another point of the push is asked about again", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["config", "hook.checks.command", "true"]);
        yield* git(repo.cwd, ["config", "hook.checks.event", "pre-push"]);
        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.equal((yield* repo.driver.pushHooks(repo.cwd))?.digest, approved?.digest);

        yield* git(repo.cwd, ["config", "hook.checks.event", "reference-transaction"]);
        const moved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(moved?.commands, approved?.commands);
        assert.notEqual(moved?.digest, approved?.digest);
        const refused = yield* repo.push(approved!.digest).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
      }),
    );

    it.effect(
      "finds configured hooks when the server's environment names one file for `git config`",
      () =>
        Effect.gen(function* () {
          const repo = yield* repoToPush();
          yield* git(repo.cwd, ["config", "hook.checks.command", "true"]);
          yield* git(repo.cwd, ["config", "hook.checks.event", "pre-push"]);
          const other = NodePath.join(yield* makeTmpDir("git-config-env-"), "config");
          NodeFS.writeFileSync(other, "");
          const env = yield* HostProcess.Environment;
          const found = yield* repo.driver
            .pushHooks(repo.cwd)
            .pipe(Effect.provideService(HostProcess.Environment, { ...env, GIT_CONFIG: other }));
          assert.deepEqual(found?.commands, [{ name: "checks", command: "true" }]);
        }),
    );

    // The files husky 9.1.7 installs: `_/pre-push` is what Git runs, `_/h` is its runner.
    const HUSKY_SHIM = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';
    const HUSKY_RUNNER = [
      "#!/usr/bin/env sh",
      '[ "$HUSKY" = "2" ] && set -x',
      'n=$(basename "$0")',
      's=$(dirname "$(dirname "$0")")/$n',
      "",
      '[ ! -f "$s" ] && exit 0',
      "",
      'if [ -f "$HOME/.huskyrc" ]; then',
      "\techo \"husky - '~/.huskyrc' is DEPRECATED, please move your code to ~/.config/husky/init.sh\"",
      "fi",
      'i="${XDG_CONFIG_HOME:-$HOME/.config}/husky/init.sh"',
      '[ -f "$i" ] && . "$i"',
      "",
      '[ "${HUSKY-}" = "0" ] && exit 0',
      "",
      'export PATH="node_modules/.bin:$PATH"',
      'sh -e "$s" "$@"',
      "c=$?",
      "",
      '[ $c != 0 ] && echo "husky - $n script failed (code $c)"',
      '[ $c = 127 ] && echo "husky - command not found in PATH=$PATH"',
      "exit $c",
      "",
    ].join("\n");

    it.effect("an approval of a husky hook covers the script husky runs for it", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const husky = NodePath.join(repo.cwd, ".husky");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".husky/_"]);
        NodeFS.mkdirSync(NodePath.join(husky, "_"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(husky, "_", "pre-push"), HUSKY_SHIM, { mode: 0o755 });
        NodeFS.writeFileSync(NodePath.join(husky, "_", "h"), HUSKY_RUNNER);
        // The project's own script finds a file beside itself, and the runner one beside `$0`.
        NodeFS.writeFileSync(NodePath.join(husky, "label.sh"), "label=first\n");
        const writeScript = (word: string) =>
          NodeFS.writeFileSync(
            NodePath.join(husky, "pre-push"),
            `. "$(dirname "$0")/label.sh"\necho "${word} $label $1" >> '${repo.ran}'\n`,
          );
        writeScript("ran");
        // The runner reads these from whoever runs the suite; here it gets none of them.
        const home = yield* makeTmpDir("git-husky-home-");
        const env = { ...(yield* HostProcess.Environment), HOME: home, XDG_CONFIG_HOME: home };
        const push = (digest: string) =>
          repo
            .push(digest)
            .pipe(Effect.provideService(HostProcess.Environment, { ...env, HUSKY: undefined }));

        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(approved?.files, [
          NodePath.join(husky, "_", "pre-push"),
          NodePath.join(husky, "_", "h"),
          NodePath.join(husky, "pre-push"),
        ]);

        // Editing the script, not the file Git runs, is a change to what was approved.
        writeScript("edited");
        const refused = yield* push(approved!.digest).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
        assert.equal(repo.hooksRun(), "");

        const current = yield* repo.driver.pushHooks(repo.cwd);
        assert.notEqual(current?.digest, approved?.digest);
        assert.deepInclude(yield* push(current!.digest), { status: "pushed" });
        assert.equal(repo.hooksRun(), "edited first origin\n");
      }),
    );

    it.effect("pushes to the requested remote instead of the primary remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const originRemote = yield* makeTmpDir("git-origin-remote-");
        const publishRemote = yield* makeTmpDir("git-publish-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(originRemote, ["init", "--bare"]);
        yield* git(publishRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", originRemote]);
        yield* git(cwd, ["remote", "add", "origin-1", publishRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null, { remoteName: "origin-1" });

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "main",
          upstreamBranch: "origin-1/main",
          setUpstream: true,
        });
        assert.equal(
          yield* git(publishRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
          "initial commit",
        );
        const originMain = yield* driver.execute({
          operation: "GitVcsDriver.test.originMainMissing",
          cwd: originRemote,
          args: ["--git-dir=.", "show-ref", "--verify", "--quiet", "refs/heads/main"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });
        assert.notEqual(originMain.exitCode, 0);
      }),
    );

    it.effect("pushes to a reused remote whose name ends in Unicode whitespace", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const trimmedRemote = yield* makeTmpDir("git-trimmed-remote-");
        const publishRemote = yield* makeTmpDir("git-publish-remote-");
        const remoteName = "team\u00a0";
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(trimmedRemote, ["init", "--bare"]);
        yield* git(publishRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "team", trimmedRemote]);
        yield* git(cwd, ["remote", "add", remoteName, publishRemote]);

        const reused = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: publishRemote,
        });
        assert.equal(reused, remoteName);
        const pushed = yield* driver.pushCurrentBranch(cwd, null, { remoteName: reused });

        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: `${remoteName}/main` });
        assert.equal(
          yield* git(publishRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
          "initial commit",
        );
        assert.equal(yield* git(trimmedRemote, ["--git-dir=.", "for-each-ref"]), "");
      }),
    );

    it.effect.each([
      { configKey: "branch.topic.pushRemote", upstreamGone: false },
      { configKey: "remote.pushDefault", upstreamGone: false },
      { configKey: "branch.topic.pushRemote", upstreamGone: true },
    ] as const)(
      "pushes a branch tracking its upstream head to the $configKey remote (upstream gone: $upstreamGone)",
      ({ configKey, upstreamGone }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const forkRemote = yield* makeTmpDir("git-fork-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(forkRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", forkRemote]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["push", "upstream", "topic"]);
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(cwd, ["branch", "--set-upstream-to=upstream/topic"]);
          yield* git(cwd, ["config", configKey, "fork"]);
          const upstreamTopicSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "fork.txt", "fork\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add fork update", "");
          if (upstreamGone) {
            yield* git(upstreamRemote, ["--git-dir=.", "update-ref", "-d", "refs/heads/topic"]);
            yield* git(cwd, ["fetch", "--prune", "upstream"]);
          }

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "topic",
            upstreamBranch: "fork/topic",
            pushRemote: "fork",
            setUpstream: false,
          });
          assert.equal(
            yield* git(forkRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
            "Add fork update",
          );
          if (!upstreamGone) {
            assert.equal(
              yield* git(upstreamRemote, ["--git-dir=.", "rev-parse", "topic"]),
              upstreamTopicSha,
            );
          }
          assert.deepEqual(
            [
              yield* git(cwd, ["config", "branch.topic.remote"]),
              yield* git(cwd, ["config", "branch.topic.merge"]),
            ],
            ["upstream", "refs/heads/topic"],
          );
        }),
    );

    it.effect.each(["deleted", "rewound"] as const)(
      "pushes an up-to-date tracked branch to the push remote when its branch there is %s",
      (forkState) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const forkRemote = yield* makeTmpDir("git-fork-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(forkRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", forkRemote]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
          yield* git(cwd, ["add", "-A"]);
          yield* driver.commit(cwd, "Add upstream update", "");
          yield* git(cwd, ["push", "-u", "upstream", "topic"]);
          yield* git(cwd, ["config", "remote.pushDefault", "fork"]);
          // Another checkout changes the fork after this one last fetched it,
          // leaving a local fork/topic that still contains HEAD.
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(
            forkRemote,
            forkState === "deleted"
              ? ["--git-dir=.", "update-ref", "-d", "refs/heads/topic"]
              : ["--git-dir=.", "update-ref", "refs/heads/topic", "topic~1"],
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            upstreamBranch: "fork/topic",
            pushRemote: "fork",
          });
          assert.equal(
            yield* git(forkRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
            "Add upstream update",
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect.each([
      { pushUrls: [], status: "skipped_up_to_date" },
      { pushUrls: ["mirror"], status: "pushed" },
      { pushUrls: ["fork", "mirror"], status: "pushed" },
    ] as const)(
      "skips an up-to-date tracked branch only when every push URL has it (pushurl $pushUrls)",
      ({ pushUrls, status }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const remotes = {
            fork: yield* makeTmpDir("git-fork-remote-"),
            mirror: yield* makeTmpDir("git-mirror-remote-"),
          };
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(remotes.fork, ["init", "--bare"]);
          yield* git(remotes.mirror, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", remotes.fork]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["push", "-u", "upstream", "topic"]);
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(cwd, ["config", "remote.pushDefault", "fork"]);
          for (const name of pushUrls) {
            yield* git(cwd, ["remote", "set-url", "--add", "--push", "fork", remotes[name]]);
          }

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, { status, upstreamBranch: "fork/topic", pushRemote: "fork" });
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          for (const name of pushUrls) {
            assert.equal(
              yield* git(remotes[name], ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
              head,
            );
          }
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect("pushes an up-to-date branch whose tracked remote has a separate push URL", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fetchRemote = yield* makeTmpDir("git-fetch-remote-");
        const pushRemote = yield* makeTmpDir("git-push-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(fetchRemote, ["init", "--bare"]);
        yield* git(pushRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fetchRemote]);
        yield* git(cwd, ["checkout", "-b", "topic"]);
        yield* git(cwd, ["push", "-u", "origin", "topic"]);
        yield* git(cwd, ["remote", "set-url", "--push", "origin", pushRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/topic" });
        assert.equal(
          yield* git(pushRemote, ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    );

    it.effect("skips an up-to-date branch whose differently named upstream is its base", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
        const forkRemote = yield* makeTmpDir("git-fork-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(upstreamRemote, ["init", "--bare"]);
        yield* git(forkRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
        yield* git(cwd, ["remote", "add", "fork", forkRemote]);
        yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/release"]);
        yield* git(cwd, ["fetch", "upstream"]);
        yield* git(cwd, ["checkout", "-b", "topic", "--track", "upstream/release"]);
        yield* git(cwd, ["config", "remote.pushDefault", "fork"]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "skipped_up_to_date",
          upstreamBranch: "upstream/release",
        });
        assert.equal(yield* git(forkRemote, ["--git-dir=.", "branch", "--list", "topic"]), "");
      }),
    );
  });
});
