// oxlint-disable effecttsgo/node-builtin-import -- realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { AGENT_OOM_SCORE_ADJ } from "@onicode/shared/AgentScope";
import * as HostProcess from "@onicode/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import { afterAll } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { VcsRef, type WorktreeSubmodules } from "@onicode/contracts";
import { symlinksSupported } from "@onicode/shared/testing/symlinks";
import { makeGitVcsDriverCore, parseGitCheckoutProgressLine } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { WORKTREE_REMOVE_TIMEOUT_MS } from "./worktreeRemoval.ts";
import {
  decodeVcsRef,
  decodeVcsListRefsResult,
  layerServerConfig,
  layerTest,
  makeSuccessfulHandle,
  makeFailedHandle,
  makeTmpDir,
  writeTextFile,
  git,
  porcelainPath,
  gitAtLeast,
  gitHasReftable,
  withGitFileProtocol,
  initRepoWithCommit,
  commitInitialRepo,
  cleanupRepoTemplate,
} from "./GitVcsDriverCore.testkit.ts";

afterAll(cleanupRepoTemplate);

it.layer(layerTest)("GitVcsDriver core integration - status and worktrees", (it) => {
  describe("repository status", () => {
    it.effect("reads the current branch and upstream by name when other refs share them", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["checkout", "-b", "release"]);
        yield* git(cwd, ["push", "-u", "origin", "release"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "unpushed"]);
        yield* git(cwd, ["branch", "origin/release"]);
        yield* git(cwd, ["tag", "release"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const remoteStatus = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        assert.equal(remoteStatus.branch, "release");
        assert.equal(remoteStatus.upstreamRef, "origin/release");
        assert.equal(remoteStatus.aheadCount, 1);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const branchRange = preview.sources.find((source) => source.kind === "branch-range");
        assert.equal(branchRange?.headRef, "release");
      }),
    );

    it.effect("reports a local upstream without a slash and its divergence", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);
        yield* git(cwd, ["branch", "feature"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "advance base"]);
        yield* git(cwd, ["checkout", "feature"]);
        yield* git(cwd, ["branch", `--set-upstream-to=${initialBranch}`]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const remoteStatus = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        assert.equal(remoteStatus.upstreamRef, initialBranch);
        assert.equal(remoteStatus.hasUpstream, true);
        assert.equal(remoteStatus.aheadCount, 0);
        assert.equal(remoteStatus.behindCount, 1);
      }),
    );

    it.effect("does not open a project folder laid out as a bare repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        // Plain files a project save or a clone can hold. Git discovers them as a bare repository.
        const planted = pathService.join(cwd, "planted");
        yield* writeTextFile(planted, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(planted, "objects/info/keep", "");
        yield* writeTextFile(planted, "refs/heads/keep", "");
        yield* writeTextFile(
          planted,
          "config",
          '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran >> fsmonitor-runs; false"\n',
        );

        yield* Effect.exit(driver.statusDetailsLocal(planted));
        assert.isFalse(yield* fileSystem.exists(pathService.join(planted, "fsmonitor-runs")));
        assert.isTrue((yield* driver.statusDetailsLocal(cwd)).isRepo);
      }),
    );

    it.effect("reads Changes totals and review diffs without minimizing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "diff.algorithm", "myers"]);
        // Repeated lines make the default and minimal algorithms choose different edits.
        const lines = Array.from({ length: 2000 }, (_, index) => index);
        yield* writeTextFile(
          cwd,
          "repeated.txt",
          lines.map((index) => `${(index ^ (index >> 3)) % 16}\n`).join(""),
        );
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "repeated lines"]);
        yield* git(cwd, ["checkout", "-b", "feature/totals"]);
        yield* writeTextFile(
          cwd,
          "repeated.txt",
          lines.map((index) => `${(index ^ (index >> 5)) % 16}\n`).join(""),
        );
        const defaultStat = yield* git(cwd, ["diff", "--numstat", "HEAD", "--"]);
        const minimalStat = yield* git(cwd, ["diff", "--minimal", "--numstat", "HEAD", "--"]);
        assert.notEqual(defaultStat, minimalStat);
        const [insertions, deletions] = defaultStat.split("\t");
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: initialBranch,
          insertions: Number(insertions),
          deletions: Number(deletions),
        });

        const defaultPatch = yield* git(cwd, [
          "diff",
          "--patch",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          "HEAD",
          "--",
        ]);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        for (const source of preview.sources) {
          assert.deepStrictEqual(source.files, [
            {
              path: "repeated.txt",
              previousPath: null,
              changeType: "change",
              additions: Number(insertions),
              deletions: Number(deletions),
            },
          ]);
          assert.strictEqual(source.diff.trim(), defaultPatch);
        }
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "lists the real repository through a symlink when a decoy repo occupies the lexical common dir",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const sandbox = yield* makeTmpDir("git-symlink-subdir-");
          yield* initRepoWithCommit(sandbox);
          yield* git(sandbox, ["branch", "-M", "decoy-only"]);
          const repo = pathService.join(sandbox, "repo");
          const link = pathService.join(sandbox, "nest", "link");
          yield* fileSystem.makeDirectory(pathService.join(repo, "sub", "dir"), {
            recursive: true,
          });
          yield* fileSystem.makeDirectory(pathService.dirname(link), { recursive: true });
          yield* fileSystem.symlink(pathService.join(repo, "sub", "dir"), link);

          yield* initRepoWithCommit(repo);
          yield* git(repo, ["checkout", "-b", "real-only"]);

          // The decoy must exist before the first lookup, which caches repository paths.
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const refs = yield* driver.listRefs({ cwd: link });
          assert.isTrue(refs.isRepo);
          assert.isFalse(refs.refs.some((ref) => ref.name === "decoy-only"));
          assert.isTrue(refs.refs.some((ref) => ref.name === "real-only"));

          yield* driver.createWorktree({
            cwd: repo,
            path: pathService.join(yield* makeTmpDir("git-worktrees-"), "real"),
            refName: "real-only",
            newRefName: "feature/real-created",
          });
          const createdRefs = yield* driver.listRefs({ cwd: link });
          assert.isFalse(createdRefs.isAtRepositoryRoot);
          assert.isFalse(createdRefs.refs.some((ref) => ref.name === "decoy-only"));
          assert.isTrue(createdRefs.refs.some((ref) => ref.name === "real-only" && ref.current));
          assert.isTrue(createdRefs.refs.some((ref) => ref.name === "feature/real-created"));
        }),
    );

    it.effect("saves stale index stats and leaves byte-identical refreshes alone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
        // diff-files never refreshes, so it lists every entry whose stat data is stale.
        assert.include(yield* git(cwd, ["diff-files", "--name-only"]), "tracked.txt");

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.strictEqual(status.branchChanges?.insertions, 0);
        assert.strictEqual(status.branchChanges?.deletions, 0);
        assert.strictEqual(yield* git(cwd, ["diff-files", "--name-only"]), "");

        const indexPath = path.join(cwd, ".git", "index");
        // Git rewrites an index with racily clean entries even if the refreshed bytes match.
        yield* fileSystem.utimes(indexPath, 1_000_000_000, 1_000_000_000);
        const before = NodeFS.statSync(indexPath, { bigint: true });
        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        const after = NodeFS.statSync(indexPath, { bigint: true });
        assert.strictEqual(after.mtimeNs, before.mtimeNs);
        assert.strictEqual(after.ino, before.ino);
        assert.deepStrictEqual(
          (yield* fileSystem.readDirectory(path.join(cwd, ".git"))).filter((name) =>
            name.startsWith("index."),
          ),
          [],
        );
      }),
    );

    it.effect("reads status and the numstat from the refreshed index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.utimes(path.join(cwd, "README.md"), 1_000_000_000, 1_000_000_000);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const staleAtRead: string[] = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (
            ChildProcess.isStandardCommand(command) &&
            ["status", "diff-index"].some((name) => command.args.includes(name))
          ) {
            // Each reader would hash a file listed here again.
            staleAtRead.push(
              NodeChildProcess.execFileSync("git", ["diff-files", "--name-only"], {
                cwd,
                encoding: "utf8",
              }),
            );
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* driver.statusDetailsLocal(cwd);

        assert.deepStrictEqual(staleAtRead, ["", ""]);
      }),
    );

    it.effect("gives status and the numstat their full timeout after a slow index refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "changed\n");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const refreshing = yield* Deferred.make<void>();
        const reading = yield* Deferred.make<void>();
        let readers = 0;
        // Each command takes 20 seconds of its 30, as a slow clean filter makes it.
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
          if (command.args.includes("--refresh")) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                ...makeSuccessfulHandle(""),
                exitCode: Deferred.succeed(refreshing, undefined).pipe(
                  Effect.andThen(Effect.sleep("20 seconds")),
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              }),
            );
          }
          if (!["status", "diff-index"].some((name) => command.args.includes(name))) {
            return delegate.spawn(command);
          }
          return (++readers === 2 ? Deferred.succeed(reading, undefined) : Effect.void).pipe(
            Effect.andThen(Effect.sleep("20 seconds")),
            Effect.andThen(delegate.spawn(command)),
          );
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const fiber = yield* driver.statusDetailsLocal(cwd).pipe(Effect.forkScoped);
        yield* Deferred.await(refreshing);
        yield* TestClock.adjust("20 seconds");
        yield* Deferred.await(reading);
        yield* TestClock.adjust("20 seconds");
        const status = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          status.workingTree.files.map((file) => ({
            path: file.path,
            insertions: file.insertions,
            deletions: file.deletions,
          })),
          [{ path: "README.md", insertions: 1, deletions: 1 }],
        );
      }),
    );

    it.effect("reports status when the index refresh prints more than its output limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "changed\n");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        // update-index --refresh prints a line for every unmerged path, even with -q.
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.args.includes("--refresh")
            ? Effect.succeed(makeSuccessfulHandle("path: needs merge\n".repeat(60_000)))
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const status = yield* driver.statusDetailsLocal(cwd);

        assert.deepStrictEqual(
          status.workingTree.files.map((file) => file.path),
          ["README.md"],
        );
      }),
    );

    it.effect("keeps the real index's shared index when it saves an index refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* git(cwd, ["config", "core.splitIndex", "true"]);
        yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "now"]);
        // Zero writes a new shared index on every index write, which then expires the old one.
        yield* git(cwd, ["config", "splitIndex.maxPercentChange", "0"]);
        yield* git(cwd, ["update-index", "--split-index"]);
        const sharedIndexes = Effect.map(
          fileSystem.readDirectory(path.join(cwd, ".git")),
          (names) => names.filter((name) => name.startsWith("sharedindex.")),
        );
        const before = yield* sharedIndexes;
        for (const name of ["README.md", "tracked.txt"]) {
          yield* fileSystem.utimes(path.join(cwd, name), 1_000_000_000, 1_000_000_000);
        }

        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        // The real index may not be swapped, so the shared index it names has to outlive the refresh.
        const after = yield* sharedIndexes;
        for (const name of before) assert.include(after, name);
      }),
    );

    it.effect("keeps the untracked cache when it saves an index refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const indexPath = path.join(cwd, ".git", "index");
        yield* writeTextFile(cwd, "tracked.txt", "same content\n");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* git(cwd, ["commit", "-m", "add tracked file"]);
        yield* git(cwd, ["config", "core.untrackedCache", "true"]);
        yield* writeTextFile(cwd, "untracked.txt", "new\n");
        yield* git(cwd, ["status"], { GIT_OPTIONAL_LOCKS: "1" });
        yield* fileSystem.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
        assert.include(
          Buffer.from(yield* fileSystem.readFile(indexPath)).toString("latin1"),
          "UNTR",
        );

        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.strictEqual(yield* git(cwd, ["diff-files", "--name-only"]), "");
        assert.include(
          Buffer.from(yield* fileSystem.readFile(indexPath)).toString("latin1"),
          "UNTR",
        );
      }),
    );

    it.effect("leaves a submodule's index alone when it saves an index refresh", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const shared = path.join(cwd, "shared");
        const submoduleIndex = path.resolve(
          shared,
          yield* git(shared, ["rev-parse", "--git-path", "index"]),
        );
        for (const name of yield* git(shared, ["ls-files"]).pipe(
          Effect.map((s) => s.split("\n")),
        )) {
          yield* fileSystem.utimes(path.join(shared, name), 1_000_000_000, 1_000_000_000);
        }
        const before = NodeFS.statSync(submoduleIndex).ino;

        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        // A rewrite would mean a Git child took the submodule's index.lock during Onicode's read.
        assert.strictEqual(NodeFS.statSync(submoduleIndex).ino, before);
      }).pipe(withGitFileProtocol),
    );

    it.effect("reads Changes totals with untracked files when requested", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pathService = yield* Path.Path;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["checkout", "-b", "feature/totals"]);
        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\n");
        yield* git(cwd, ["commit", "-am", "commit edit"]);
        yield* writeTextFile(cwd, "nested/untracked.txt", "one\ntwo\n");
        yield* writeTextFile(cwd, "new [1].txt", "literal\n");

        const nested = pathService.join(cwd, "nested");
        const alias = pathService.join(yield* makeTmpDir(), "alias");
        const platform = yield* HostProcess.Platform;
        yield* Effect.promise(() =>
          NodeFS.promises.symlink(nested, alias, platform === "win32" ? "junction" : "dir"),
        );
        const status = yield* driver.statusDetailsLocal(alias, {
          includeBranchChanges: true,
        });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "main",
          insertions: 4,
          deletions: 0,
        });
        yield* driver.ensureRemote({ cwd: alias, preferredName: "origin", url: cwd });
        assert.isTrue((yield* driver.statusDetailsLocal(alias)).hasOriginRemote);
        assert.isUndefined((yield* driver.statusDetailsLocal(cwd)).branchChanges);
      }),
    );

    it.effect("Changes compares the default branch with its tracking upstream, not origin", () =>
      Effect.gen(function* () {
        // `origin` is a fork whose main is behind; the checkout tracks the
        // canonical repository through a second remote.
        const canonical = yield* makeTmpDir();
        yield* initRepoWithCommit(canonical);
        yield* git(canonical, ["branch", "-M", "main"]);
        const fork = yield* makeTmpDir();
        yield* git(fork, ["clone", "--quiet", canonical, "."]);
        yield* writeTextFile(canonical, "canonical.txt", "one\ntwo\nthree\n");
        yield* git(canonical, ["add", "canonical.txt"]);
        yield* git(canonical, ["commit", "-m", "canonical moves ahead"]);

        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", canonical]);
        yield* git(cwd, ["fetch", "--quiet", "--all"]);
        yield* git(cwd, ["reset", "--hard", "--quiet", "upstream/main"]);
        yield* git(cwd, ["branch", "--set-upstream-to=upstream/main", "main"]);

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "upstream/main",
          insertions: 0,
          deletions: 0,
        });
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.strictEqual(changes.baseRef, "upstream/main");
        assert.deepStrictEqual(changes.files, []);

        // Without an upstream the primary remote's copy stays the base.
        yield* git(cwd, ["branch", "--unset-upstream", "main"]);
        const untracked = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(untracked.branchChanges, {
          baseRef: "origin/main",
          insertions: 3,
          deletions: 0,
        });
      }),
    );

    it.effect(
      "counts many untracked files exactly while collapsing their directory in status",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const untrackedScanRoots: string[][] = [];
          const indexCommands = new Set<string>();
          let numstatReads = 0;
          const spawner = ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              if (command.args.includes("--numstat")) numstatReads++;
              const indexCommand = [
                "status",
                "diff-index",
                "ls-files",
                "diff",
                "update-index",
                "add",
              ].find((name) => command.args.includes(name));
              if (indexCommand !== undefined) {
                // The index refresh writes the user's index, so it keeps their untracked cache.
                const untrackedCache = command.args.includes("--refresh") ? "keep" : "false";
                assert.deepStrictEqual(
                  command.args.slice(0, 4),
                  ["-c", "core.fsmonitor=false", "-c", `core.untrackedCache=${untrackedCache}`],
                  indexCommand,
                );
                indexCommands.add(indexCommand);
              }
              if (indexCommand === "ls-files" && command.args.includes("--others")) {
                untrackedScanRoots.push(
                  command.args.slice(command.args.indexOf("--") + 1).map(String),
                );
              }
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(cwd, ["checkout", "-b", "feature/many-untracked"]);
          yield* writeTextFile(cwd, ".git/info/exclude", "ignored.txt\n");
          yield* writeTextFile(cwd, "bulk[1]/ignored.txt", "ignored\n");
          const clean = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(clean.branchChanges, {
            baseRef: "main",
            insertions: 0,
            deletions: 0,
          });
          assert.deepStrictEqual(untrackedScanRoots, []);
          assert.equal(numstatReads, 1, "the branch and worktree share the same base");
          yield* Effect.forEach(
            Array.from({ length: 1_001 }, (_, index) => `bulk[1]/${index}.txt`),
            (file) => writeTextFile(cwd, file, "one\ntwo\n"),
            { concurrency: 32, discard: true },
          );

          for (const scenario of ["normal", "all", "no", "long names"]) {
            if (scenario === "long names") {
              yield* Effect.forEach(
                Array.from({ length: 50 }, (_, index) => `${"a".repeat(180)}-${index}.txt`),
                (file) => writeTextFile(cwd, file, "long name\n"),
                { concurrency: 32, discard: true },
              );
            }
            const mode = scenario === "long names" ? "normal" : scenario;
            yield* git(cwd, ["config", "status.showUntrackedFiles", mode]);
            untrackedScanRoots.length = 0;
            const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
            assert.deepStrictEqual(status.branchChanges, {
              baseRef: "main",
              insertions: scenario === "long names" ? 2_052 : 2_002,
              deletions: 0,
            });
            assert.deepStrictEqual(untrackedScanRoots, [
              scenario === "normal" || scenario === "no" ? [":(top,literal)bulk[1]/"] : [],
            ]);
            if (scenario === "normal" || scenario === "no") {
              assert.deepStrictEqual(
                status.workingTree.files.map((file) => file.path),
                ["bulk[1]/"],
              );
            } else if (scenario === "all") {
              assert.lengthOf(status.workingTree.files, 1_001);
            }
          }
          assert.sameMembers(
            [...indexCommands],
            ["status", "diff-index", "ls-files", "diff", "update-index", "add"],
          );
        }),
    );

    it.effect(
      "reports a new repository without waiting on a huge untracked file's line count",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* git(cwd, ["init", "-b", "main"]);
          yield* writeTextFile(cwd, "small.txt", "line\n");
          yield* writeTextFile(cwd, "large.data", "");
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          yield* fileSystem.truncate(pathService.join(cwd, "large.data"), 8 * 1024 * 1024 * 1024);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const totalsDiffSettled = yield* Deferred.make<void>();
          const largeFileDiffAbandonedAt = yield* Deferred.make<number>();
          // Stands in for `git diff --numstat` reading gigabytes of untracked file content.
          const readsLargeFile = (command: ChildProcess.Command) => {
            const indexFile =
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("--numstat") &&
              command.options.env?.GIT_INDEX_FILE;
            return (
              typeof indexFile === "string" &&
              NodeFS.readFileSync(indexFile).includes(Buffer.from("large.data"))
            );
          };
          const spawner = ChildProcessSpawner.make((command) =>
            readsLargeFile(command)
              ? Deferred.succeed(totalsDiffSettled, undefined).pipe(
                  Effect.as(
                    ChildProcessSpawner.makeHandle({
                      ...makeSuccessfulHandle(""),
                      isRunning: Effect.succeed(true),
                      exitCode: Effect.never.pipe(
                        Effect.onInterrupt(() =>
                          Clock.currentTimeMillis.pipe(
                            Effect.flatMap((now) =>
                              Deferred.succeed(largeFileDiffAbandonedAt, now),
                            ),
                          ),
                        ),
                      ),
                    }),
                  ),
                )
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          const startedAt = yield* Clock.currentTimeMillis;

          const status = yield* driver
            .statusDetailsLocal(cwd, { includeDivergence: false, includeBranchChanges: true })
            .pipe(Effect.forkChild);
          yield* Effect.raceFirst(Deferred.await(totalsDiffSettled), Fiber.await(status));
          // Git's default command timeout, which is what releases the status on main.
          yield* TestClock.adjust("30 seconds");
          const reported = yield* Fiber.join(status);

          const statusHeldForMs = (yield* Deferred.isDone(largeFileDiffAbandonedAt))
            ? (yield* Deferred.await(largeFileDiffAbandonedAt)) - startedAt
            : 0;
          assert.isAtMost(statusHeldForMs, 5_000, "status waited on the untracked line count");
          assert.isTrue(reported.isRepo);
          assert.strictEqual(reported.branch, "main");
        }).pipe(Effect.provide(layerServerConfig)),
    );

    it.effect("counts totals when a large unstaged copy of a removed file stays on disk", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "asset.data", "old\n");
        yield* git(cwd, ["add", "asset.data"]);
        yield* git(cwd, ["commit", "-m", "add asset"]);
        yield* git(cwd, ["rm", "--cached", "asset.data"]);
        yield* fileSystem.truncate(pathService.join(cwd, "asset.data"), 257 * 1024 * 1024);
        yield* writeTextFile(cwd, "ordinary.txt", "new\n");

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 1,
          deletions: 1,
        });
        const preview = yield* driver.getReviewDiffPreview({ cwd, metadataOnly: true });
        assert.deepStrictEqual(
          preview.sources.find((source) => source.kind === "working-tree")?.files,
          [
            {
              path: "asset.data",
              previousPath: null,
              changeType: "deleted",
              additions: 0,
              deletions: 1,
            },
            {
              path: "ordinary.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ],
        );
      }),
    );

    it.effect("keeps an oversized untracked file out of the review diff", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "ordinary.txt", "new\n");
        yield* writeTextFile(cwd, "large.data", "");
        // Sparse: the logical size is over the budget without allocating it.
        yield* fileSystem.truncate(pathService.join(cwd, "large.data"), 257 * 1024 * 1024);

        const preview = yield* driver.getReviewDiffPreview({ cwd, metadataOnly: true });

        const source = preview.sources.find((source) => source.kind === "working-tree")!;
        assert.isUndefined(source.files);
        assert.isUndefined(source.patchesDeferred);
        assert.isTrue(source.truncated);
        assert.include(source.diff, "+# tracked change");
        assert.include(source.diff, "b/ordinary.txt");
        assert.notInclude(source.diff, "large.data");
      }),
    );

    it.effect("reports changes to a file named HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "HEAD", "first line\n");
        yield* git(cwd, ["add", "HEAD"]);
        yield* git(cwd, ["commit", "-m", "add HEAD file"]);
        yield* writeTextFile(cwd, "HEAD", "first line\nsecond line\n");

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.hasWorkingTreeChanges, true);
        assert.deepInclude(status.workingTree.files, {
          path: "HEAD",
          insertions: 1,
          deletions: 0,
        });
      }),
    );

    it.effect("commits renamed and non-ASCII paths with the original message", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "src/old.ts", "one\ntwo\nthree\n");
        yield* writeTextFile(cwd, "café notes.md", "draft\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add files"]);
        yield* git(cwd, ["mv", "src/old.ts", "src/new.ts"]);
        yield* writeTextFile(cwd, "src/new.ts", "one\ntwo\nthree\nfour\n");
        yield* writeTextFile(cwd, "café notes.md", "draft\nedit\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetails(cwd);

        assert.deepEqual(status.workingTree.files, [
          { path: "café notes.md", insertions: 1, deletions: 0 },
          { path: "src/new.ts", insertions: 1, deletions: 0 },
          { path: "src/old.ts", insertions: 0, deletions: 0 },
        ]);
        yield* git(cwd, ["config", "i18n.commitEncoding", "ISO-8859-1"]);
        yield* driver.commit(cwd, "Update café notes", "Résumé", {
          stage: { filePaths: status.workingTree.files.map((file) => file.path) },
        });
        assert.equal(
          yield* git(cwd, ["log", "-1", "--encoding=UTF-8", "--format=%B"]),
          "Update café notes\n\nRésumé",
        );
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }),
    );

    it.effect("commits selected files from a nested project directory", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        // A root basename ending in whitespace catches a root lookup that trims Git's output.
        // Windows strips trailing spaces from folder names.
        const cwd = path.join(
          yield* makeTmpDir(),
          HostProcess.Platform.defaultValue() === "win32" ? "repo" : "repo ",
        );
        yield* (yield* FileSystem.FileSystem).makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "nested/tracked.txt", "one\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add nested file"]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "one\ntwo\n");
        yield* writeTextFile(cwd, "nested/new.txt", "new\n");
        yield* writeTextFile(cwd, "README.md", "# test\nleft out\n");
        const nestedCwd = path.join(cwd, "nested");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetails(nestedCwd);

        assert.deepEqual(status.workingTree.files, [
          { path: "nested/new.txt", insertions: 0, deletions: 0 },
          { path: "nested/tracked.txt", insertions: 1, deletions: 0 },
          { path: "README.md", insertions: 1, deletions: 0 },
        ]);
        // The root is what the paths above are relative to, not the nested cwd, and it keeps
        // the trailing space so the resolved editor target is the file that exists.
        assert.equal(status.workingTree.rootPath, NodeFS.realpathSync.native(cwd));
        assert.equal(
          NodeFS.existsSync(path.join(status.workingTree.rootPath!, "nested", "new.txt")),
          true,
        );
        yield* driver.commit(nestedCwd, "Commit nested selection", "", {
          stage: { filePaths: ["nested/new.txt", "nested/tracked.txt"] },
        });
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "M README.md");
      }),
    );

    it.effect("reports the linked worktree as the root of a nested directory in it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const worktreePath = yield* makeTmpDir("git-vcs-driver-linked-");
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "nested/tracked.txt", "one\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add nested file"]);
        yield* git(cwd, ["worktree", "add", "-b", "feature/linked", worktreePath]);
        yield* writeTextFile(worktreePath, "nested/tracked.txt", "one\ntwo\n");
        yield* writeTextFile(worktreePath, "nested/new.txt", "new\n");
        const nestedCwd = (yield* Path.Path).join(worktreePath, "nested");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const status = yield* driver.statusDetails(nestedCwd);

        assert.deepEqual(status.workingTree.files, [
          { path: "nested/new.txt", insertions: 0, deletions: 0 },
          { path: "nested/tracked.txt", insertions: 1, deletions: 0 },
        ]);
        assert.equal(
          NodeFS.realpathSync.native(status.workingTree.rootPath!),
          NodeFS.realpathSync.native(worktreePath),
        );
      }),
    );

    it.effect("reports default-branch delta separately from upstream delta", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "feature/synced"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);
        yield* git(cwd, ["push", "-u", "origin", "feature/synced"]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.hasUpstream, true);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
      }),
    );

    it.effect("reports status on unborn HEAD without failing or dropping its upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);

        const status = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });

        assert.equal(status.isRepo, true);
        assert.equal(status.branch, initialBranch);
        assert.equal(status.hasUpstream, false);
        assert.equal(status.aheadCount, 0);
        assert.equal(status.behindCount, 0);

        const seed = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(seed);
        yield* git(remote, ["init", "--bare"]);
        yield* git(seed, ["push", remote, `HEAD:refs/heads/${initialBranch}`]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["config", `branch.${initialBranch}.remote`, "origin"]);
        yield* git(cwd, ["config", `branch.${initialBranch}.merge`, `refs/heads/${initialBranch}`]);
        assert.equal((yield* driver.statusDetailsLocal(cwd)).hasUpstream, true);
      }),
    );

    it.effect("polling an unborn branch keeps the upstream the full remote read reports", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        const initialBranch = yield* git(cwd, ["symbolic-ref", "--short", "HEAD"]);
        const seed = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(seed);
        yield* git(remote, ["init", "--bare"]);
        yield* git(seed, ["push", remote, `HEAD:refs/heads/${initialBranch}`]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["config", `branch.${initialBranch}.remote`, "origin"]);
        yield* git(cwd, ["config", `branch.${initialBranch}.merge`, `refs/heads/${initialBranch}`]);

        const remoteStatus = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        const poll = yield* driver.readStatusPoll(cwd, initialBranch, false);

        assert.equal(remoteStatus.hasUpstream, true);
        assert.equal(remoteStatus.upstreamRef, `origin/${initialBranch}`);
        assert.equal(remoteStatus.aheadCount, 0);
        assert.equal(remoteStatus.behindCount, 0);
        // A null poll falls back to the full read. A poll result must not contradict it.
        if (poll !== null) {
          assert.equal(poll.details.hasUpstream, remoteStatus.hasUpstream);
          assert.equal(poll.details.upstreamRef, remoteStatus.upstreamRef);
          assert.equal(poll.details.aheadCount, remoteStatus.aheadCount);
          assert.equal(poll.details.behindCount, remoteStatus.behindCount);
        }
      }),
    );

    it.effect("reports no branch while a clone has not checked out HEAD yet", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        // `git clone` points HEAD here until checkout; status then prints `branch.head (unknown)`.
        yield* (yield* FileSystem.FileSystem).writeFileString(
          NodePath.join(cwd, ".git", "HEAD"),
          "ref: refs/heads/.invalid\n",
        );

        assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, null);
      }),
    );

    it.effect("records no failed span reading status of a repository without a remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const traced = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            spans.length = 0;
            const exit = yield* effect.pipe(Effect.withTracer(tracer), Effect.exit);
            const failedSpans = spans.flatMap((span) =>
              span.status._tag === "Ended" && Exit.isFailure(span.status.exit) ? [span.name] : [],
            );
            return { exit, failedSpans };
          });

        const status = yield* traced(driver.statusDetailsRemote(cwd));
        assert.isTrue(Exit.isSuccess(status.exit));
        assert.deepStrictEqual(status.failedSpans, []);

        // A caller that needs a remote still fails, in its own span.
        const fetch = yield* traced(driver.fetchRefCommit({ cwd, ref: "refs/pull/1/head" }));
        assert.include(
          Exit.isFailure(fetch.exit) ? Cause.pretty(fetch.exit.cause) : "",
          "No git remote is configured for this repository.",
        );
        assert.deepStrictEqual(fetch.failedSpans, ["GitVcsDriver.fetchRefCommit"]);
      }),
    );

    it.effect("can read cached remote divergence without fetching upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const updater = yield* makeTmpDir("git-vcs-driver-updater-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);

        yield* git(updater, ["clone", remote, "."]);
        yield* git(updater, ["config", "user.email", "test@test.com"]);
        yield* git(updater, ["config", "user.name", "Test"]);
        yield* writeTextFile(updater, "remote.txt", "remote\n");
        yield* git(updater, ["add", "remote.txt"]);
        yield* git(updater, ["commit", "-m", "remote commit"]);
        yield* git(updater, ["push", "origin", initialBranch, `${initialBranch}:review-target`]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const remoteRefNames = Effect.map(
          driver.listRefs({ cwd, refKind: "remote", query: "review-target" }),
          ({ refs }) => refs.map((ref) => ref.name),
        );
        assert.deepEqual(yield* remoteRefNames, []);
        yield* git(cwd, [
          "symbolic-ref",
          "refs/remotes/origin/HEAD",
          `refs/remotes/origin/${initialBranch}`,
        ]);
        const linked = yield* makeTmpDir();
        yield* git(cwd, ["worktree", "add", "-b", "feature", linked]);
        const observed = yield* driver.readStatusPoll(linked, "feature", false);
        if (observed === null) return assert.fail("Expected poll inputs for the linked worktree");
        assert.equal(yield* observed.inputStampAfterLookup, observed.inputStamp);
        const cachedStatus = yield* driver.statusDetailsRemote(cwd, {
          refreshUpstream: false,
        });
        const refreshedStatus = yield* driver.statusDetailsRemote(cwd);

        assert.equal(cachedStatus.behindCount, 0);
        assert.equal(refreshedStatus.behindCount, 1);
        assert.deepEqual(yield* remoteRefNames, ["origin/review-target"]);
        const fresh = yield* driver.readStatusPoll(linked, "feature", false);
        if (fresh === null) return assert.fail("Expected poll inputs after the fetch");
        assert.notEqual(fresh.inputStamp, observed.inputStamp);
        assert.equal(yield* observed.inputStampAfterLookup, fresh.inputStamp);
        assert.notEqual(fresh.refsGeneration, observed.refsGeneration);
      }),
    );

    it.effect("a ref snapshot detects which branches are checked out in other worktrees", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const worktree = (yield* Path.Path).join(cwd, "linked checkout");
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "feature"]);
        yield* git(cwd, ["branch", "same-commit"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const snapshot = driver.readRefSnapshot(cwd);
        const initial = yield* snapshot;
        assert.isNotNull(initial);

        yield* git(cwd, ["worktree", "add", "--detach", worktree]);
        assert.equal(yield* snapshot, initial);
        yield* git(worktree, ["checkout", "feature"]);
        const attached = yield* snapshot;
        assert.isNotNull(attached);
        assert.notEqual(attached, initial);
        assert.equal(yield* snapshot, attached);
        yield* git(worktree, ["checkout", "same-commit"]);
        const switched = yield* snapshot;
        assert.isNotNull(switched);
        assert.notEqual(switched, attached);
        assert.notEqual(switched, initial);
        yield* git(cwd, ["worktree", "remove", worktree]);
        assert.equal(yield* snapshot, initial);
      }),
    );

    it.effect.each([{ reftable: false }, { reftable: gitHasReftable }])(
      "scopes linked worktree poll inputs and matches Git after ref moves (reftable: $reftable)",
      ({ reftable }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const linked = yield* makeTmpDir();
          const sibling = yield* makeTmpDir();
          yield* commitInitialRepo(cwd, [
            "--initial-branch=main",
            ...(reftable ? ["--ref-format=reftable"] : []),
          ]);
          yield* git(cwd, ["remote", "add", "origin", cwd]);
          const initial = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "next"]);
          const next = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/main", initial]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/trunk", next]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/feature", initial]);
          yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
          yield* git(cwd, ["worktree", "add", "-b", "feature", linked, next]);
          yield* git(cwd, ["worktree", "add", "-b", "sibling", sibling, initial]);
          yield* git(linked, ["branch", "--set-upstream-to=origin/feature"]);
          yield* git(cwd, ["config", "extensions.worktreeConfig", "true"]);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const readPoll = Effect.fnUntraced(function* () {
            const head = yield* driver.execute({
              operation: "GitVcsDriver.test.head",
              cwd: linked,
              args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
              allowNonZeroExit: true,
            });
            const branch = head.exitCode === 0 ? head.stdout.trim() : null;
            const poll = yield* driver.readStatusPoll(linked, branch, false);
            if (poll === null) return assert.fail("Expected a bounded poll read");
            const defaultRef = yield* git(linked, [
              "rev-parse",
              "--verify",
              "--symbolic-full-name",
              "refs/remotes/origin/HEAD",
            ]);
            const upstream = yield* driver.execute({
              operation: "GitVcsDriver.test.upstream",
              cwd: linked,
              args: ["rev-parse", "--symbolic-full-name", "@{upstream}"],
              allowNonZeroExit: true,
            });
            const hasUpstream = upstream.exitCode === 0;
            const configured = yield* driver.execute({
              operation: "GitVcsDriver.test.base",
              cwd: linked,
              args: ["config", "--get", "branch.feature.oni-merge-base-ref"],
              allowNonZeroExit: true,
            });
            const base = configured.exitCode === 0 ? configured.stdout.trim() : defaultRef;
            const aheadOfBase =
              branch === null
                ? 0
                : Number(yield* git(linked, ["rev-list", "--count", `${base}..HEAD`]));
            const [ahead = 0, behind = 0] = hasUpstream
              ? (yield* git(linked, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]))
                  .split(/\s+/)
                  .map(Number)
              : [aheadOfBase, 0];
            assert.deepStrictEqual(poll.details, {
              isRepo: true,
              branch,
              defaultBranch: defaultRef.replace("refs/remotes/origin/", ""),
              hasPrimaryRemote: true,
              isDefaultBranch: false,
              upstreamRef: hasUpstream
                ? upstream.stdout.trim().replace(/^refs\/remotes\//, "")
                : null,
              hasUpstream,
              aheadCount: ahead,
              behindCount: behind,
              aheadOfDefaultCount: aheadOfBase,
            });
            return poll.inputStamp;
          });

          let snapshot = yield* readPoll();
          const digest = yield* driver.readRefSnapshot(linked);
          yield* git(cwd, ["update-ref", "refs/onicode/checkpoints/thread/turn", next]);
          // Onicode's ref snapshot leaves checkpoint refs out, so a turn's checkpoint moves neither.
          assert.equal(yield* driver.readRefSnapshot(linked), digest);
          assert.equal(yield* readPoll(), snapshot);
          assert.notEqual(
            (yield* driver.readStatusPoll(sibling, "sibling", false))?.inputStamp,
            snapshot,
          );

          yield* git(sibling, ["update-ref", "refs/heads/sibling", next]);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/unrelated", next]);
          yield* git(cwd, ["pack-refs", "--all"]);
          assert.equal(yield* readPoll(), snapshot);
          // Divergence comes from the poll itself; readPoll checks it against Git.
          yield* git(cwd, ["update-ref", "refs/remotes/origin/feature", next]);
          snapshot = yield* readPoll();

          yield* git(cwd, [
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/trunk",
          ]);
          const movedHead = yield* readPoll();
          assert.notEqual(movedHead, snapshot);
          yield* git(cwd, ["update-ref", "refs/remotes/origin/trunk", initial]);
          const movedBase = yield* readPoll();
          assert.notEqual(movedBase, movedHead);
          yield* git(linked, [
            "config",
            "--worktree",
            "branch.feature.oni-merge-base-ref",
            "refs/remotes/origin/main",
          ]);
          const configuredBase = yield* readPoll();
          assert.notEqual(configuredBase, movedBase);
          assert.equal(
            (yield* driver.statusDetailsLocal(linked, { includeBranchChanges: true })).branchChanges
              ?.baseRef,
            "origin/main",
          );
          yield* git(linked, ["branch", "--unset-upstream"]);
          yield* readPoll();
          yield* git(linked, ["checkout", "--detach", "HEAD"]);
          const detached = yield* readPoll();
          assert.notEqual(detached, configuredBase);
          yield* git(linked, ["checkout", "feature"]);
          assert.notEqual(yield* readPoll(), detached);

          yield* git(cwd, ["branch", "local-base", initial]);
          const localWorktree = yield* makeTmpDir();
          yield* driver.createWorktree({
            cwd,
            path: localWorktree,
            refName: "refs/heads/local-base",
            baseRefName: "refs/heads/local-base",
            newRefName: "local-feature",
          });
          assert.equal(
            yield* git(localWorktree, ["config", "--get", "branch.local-feature.oni-merge-base"]),
            "local-base",
          );
          yield* git(localWorktree, ["commit", "--allow-empty", "-m", "local feature"]);
          const pollLocal = driver.readStatusPoll(localWorktree, "local-feature", false);
          const local = yield* pollLocal;
          assert.isNotNull(local);
          assert.equal(local?.details.aheadCount, 1);
          yield* git(cwd, ["update-ref", "refs/onicode/checkpoints/thread/unrelated", initial]);
          assert.equal((yield* pollLocal)?.inputStamp, local?.inputStamp);
          const featureHead = yield* git(localWorktree, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["update-ref", "refs/heads/local-base", featureHead]);
          const advanced = yield* pollLocal;
          assert.isNotNull(advanced);
          assert.notEqual(advanced?.inputStamp, local?.inputStamp);
          assert.equal(advanced?.details.aheadCount, 0);
        }),
    );

    it.effect("uses Git's exact fallback ref lookup for differently cased loose refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* commitInitialRepo(cwd, ["--initial-branch=Main"]);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "feature work"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const poll = driver.readStatusPoll(cwd, "feature", false);
        const before = yield* poll;
        assert.isNotNull(before);
        const direct = yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false });
        assert.deepStrictEqual(before?.details, direct);
        yield* git(cwd, ["update-ref", "refs/heads/Main", "HEAD"]);
        const after = yield* poll;
        assert.isNotNull(after);
        assert.deepStrictEqual(
          after?.details,
          yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false }),
        );
        // With loose refs, the filesystem decides whether Main also resolves as main.
        if (direct.aheadCount > 0) assert.notEqual(after?.inputStamp, before?.inputStamp);
      }),
    );

    it.effect("polls an unborn worktree and declines unproven ref dependencies", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init", "--initial-branch=main"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const poll = driver.readStatusPoll(cwd, "main", false);
        const unborn = yield* poll;
        assert.isNotNull(unborn);
        assert.equal((yield* poll)?.inputStamp, unborn?.inputStamp);
        assert.equal(unborn?.details.branch, "main");
        assert.isFalse(unborn?.details.hasUpstream);
        yield* commitInitialRepo(cwd);
        const born = yield* poll;
        assert.isNotNull(born);
        assert.notEqual(born?.inputStamp, unborn?.inputStamp);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "replacement"]);
        yield* git(cwd, ["replace", "HEAD^", "HEAD"]);
        assert.isNull(yield* poll);
      }),
    );

    it.effect("a ref snapshot detects branch identity, ref and ancestry changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const updater = yield* makeTmpDir("git-vcs-driver-updater-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(updater, ["clone", remote, "."]);
        yield* git(updater, ["config", "user.email", "test@test.com"]);
        yield* git(updater, ["config", "user.name", "Test"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const snapshot = driver.readRefSnapshot(cwd);

        // Newer Git can create origin/HEAD on the first fetch.
        yield* git(cwd, ["fetch", "origin"]);
        const initial = yield* snapshot;
        assert.isNotNull(initial);
        const traced = yield* snapshot.pipe(
          Effect.provideService(HostProcess.Environment, {
            ...(yield* HostProcess.Environment),
            GIT_TRACE: "1",
            GIT_TRACE_SETUP: "1",
            GIT_TRACE_PERFORMANCE: "1",
            GIT_TRACE_REFS: "1",
            GIT_TRACE_BARE: "1",
            GIT_TRACE2: "1",
            GIT_TRACE2_BRIEF: "1",
            GIT_TRACE2_PERF: "1",
            GIT_TRACE2_PERF_BRIEF: "1",
            GIT_TRACE2_EVENT: "1",
          }),
        );
        assert.equal(traced, initial);
        yield* git(cwd, [
          "update-ref",
          "refs/onicode/orchestration-v2/checkpoints/thread/turn",
          "HEAD",
        ]);
        assert.equal(yield* snapshot, initial);
        yield* git(cwd, ["fetch", "origin"]);
        assert.equal(yield* snapshot, initial);

        yield* git(cwd, ["branch", "same-commit"]);
        const beforeCheckout = yield* snapshot;
        assert.notEqual(beforeCheckout, initial);
        const refsBeforeCheckout = yield* git(cwd, ["show-ref", "--head"]);
        yield* git(cwd, ["checkout", "same-commit"]);
        assert.equal(yield* git(cwd, ["show-ref", "--head"]), refsBeforeCheckout);
        const afterCheckout = yield* snapshot;
        assert.isNotNull(afterCheckout);
        assert.notEqual(afterCheckout, beforeCheckout);
        yield* git(cwd, ["checkout", "--detach"]);
        assert.equal(yield* git(cwd, ["show-ref", "--head"]), refsBeforeCheckout);
        const detached = yield* snapshot;
        assert.isNotNull(detached);
        assert.notEqual(detached, beforeCheckout);
        assert.notEqual(detached, afterCheckout);
        assert.equal(yield* snapshot, detached);
        yield* git(cwd, ["checkout", initialBranch]);
        assert.equal(yield* snapshot, beforeCheckout);
        yield* git(cwd, ["branch", "-d", "same-commit"]);

        yield* writeTextFile(updater, "remote.txt", "remote\n");
        yield* git(updater, ["add", "remote.txt"]);
        yield* git(updater, ["commit", "-m", "remote commit"]);
        yield* git(updater, ["push", "origin", initialBranch]);
        assert.equal(yield* snapshot, initial);
        yield* git(cwd, ["fetch", "origin"]);
        const fetched = yield* snapshot;
        assert.notEqual(fetched, initial);

        // Checkpoint refs are not in the branch list.
        yield* git(cwd, ["update-ref", "refs/onicode/orchestration-v2/checkpoints/x", "HEAD"]);
        assert.equal(yield* snapshot, fetched);
        yield* git(cwd, ["update-ref", "-d", "refs/onicode/orchestration-v2/checkpoints/x"]);
        // A replacement moves merge bases without moving any tip.
        const replaced = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["replace", replaced, `origin/${initialBranch}`]);
        assert.notEqual(yield* snapshot, fetched);
        yield* git(cwd, ["replace", "-d", replaced]);
        assert.equal(yield* snapshot, fetched);
        // Upstreams, worktrees and the origin/HEAD target are, without moving any ref.
        yield* git(cwd, ["branch", "tracked"]);
        const untracked = yield* snapshot;
        yield* git(cwd, ["branch", "-u", `origin/${initialBranch}`, "tracked"]);
        assert.notEqual(yield* snapshot, untracked);
        yield* git(cwd, ["branch", "-D", "tracked"]);
        assert.equal(yield* snapshot, fetched);
        yield* git(cwd, ["branch", "occupied"]);
        const unoccupied = yield* snapshot;
        const linked = yield* makeTmpDir("git-vcs-driver-linked-");
        yield* git(cwd, ["worktree", "add", linked, "occupied"]);
        const withWorktree = yield* snapshot;
        assert.notEqual(withWorktree, unoccupied);
        const moved = `${linked}-moved`;
        yield* git(cwd, ["worktree", "move", linked, moved]);
        assert.notEqual(yield* snapshot, withWorktree);
        yield* git(cwd, ["worktree", "remove", moved]);
        assert.equal(yield* snapshot, unoccupied);
        yield* git(cwd, ["branch", "-D", "occupied"]);
        assert.equal(yield* snapshot, fetched);
        yield* git(cwd, ["push", "origin", `origin/${initialBranch}:refs/heads/same-tip`]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["remote", "set-head", "origin", initialBranch]);
        const headOnDefault = yield* snapshot;
        yield* git(cwd, ["remote", "set-head", "origin", "same-tip"]);
        assert.notEqual(yield* snapshot, headOnDefault);

        const shallow = yield* makeTmpDir("git-vcs-driver-shallow-");
        yield* git(shallow, ["clone", "--depth=1", NodeURL.pathToFileURL(remote).href, "."]);
        const shallowRefs = yield* git(shallow, ["show-ref", "--head"]);
        const shallowSnapshot = yield* driver.readRefSnapshot(shallow);
        assert.isNotNull(shallowSnapshot);
        const shallowBranch = yield* git(shallow, ["symbolic-ref", "--short", "HEAD"]);
        const shallowInputs = yield* driver.readStatusPoll(shallow, shallowBranch, false);
        assert.isNotNull(shallowInputs);
        const shallowWorktree = yield* makeTmpDir("git-vcs-driver-shallow-worktree-");
        yield* git(shallow, ["worktree", "add", "--detach", shallowWorktree]);
        const worktreeSnapshot = yield* driver.readRefSnapshot(shallowWorktree);
        assert.isNotNull(worktreeSnapshot);
        const worktreeInputs = yield* driver.readStatusPoll(shallowWorktree, null, false);
        assert.isNotNull(worktreeInputs);
        yield* git(shallow, ["fetch", "--unshallow", "origin"]);
        assert.equal(yield* git(shallow, ["show-ref", "--head"]), shallowRefs);
        const unshallowSnapshot = yield* driver.readRefSnapshot(shallow);
        const unshallowWorktreeSnapshot = yield* driver.readRefSnapshot(shallowWorktree);
        assert.isNotNull(unshallowSnapshot);
        assert.isNotNull(unshallowWorktreeSnapshot);
        assert.notEqual(unshallowSnapshot, shallowSnapshot);
        assert.notEqual(unshallowWorktreeSnapshot, worktreeSnapshot);
        const deepened = yield* driver.readStatusPoll(shallow, shallowBranch, false);
        const deepenedWorktree = yield* driver.readStatusPoll(shallowWorktree, null, false);
        assert.isNotNull(deepened);
        assert.isNotNull(deepenedWorktree);
        assert.notEqual(deepened?.inputStamp, shallowInputs?.inputStamp);
        assert.notEqual(deepenedWorktree?.inputStamp, worktreeInputs?.inputStamp);

        // Remotes are derived from `git config --list -z` without spawning `git remote`.
        const remoteConfigRepo = yield* makeTmpDir("git-vcs-driver-remote-config-");
        yield* git(remoteConfigRepo, ["init", "-b", "main"]);
        yield* git(remoteConfigRepo, ["config", "user.email", "test@example.com"]);
        yield* git(remoteConfigRepo, ["config", "user.name", "Test"]);
        yield* git(remoteConfigRepo, ["commit", "--allow-empty", "-m", "init"]);
        yield* git(remoteConfigRepo, ["config", "remote.pushDefault", "origin"]);
        const spanNames: Array<string> = [];
        const recordSpans = Tracer.make({
          span: (options) => {
            spanNames.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        });
        const noRemotePoll = yield* driver
          .readStatusPoll(remoteConfigRepo, "main", false)
          .pipe(Effect.withTracer(recordSpans));
        assert.isNotNull(noRemotePoll);
        assert.isFalse(noRemotePoll!.details.hasPrimaryRemote);
        assert.notInclude(spanNames, "GitVcsDriver.listRemoteNames");
        yield* git(remoteConfigRepo, [
          "remote",
          "add",
          "my.remote",
          NodeURL.pathToFileURL(remote).href,
        ]);
        const withRemotePoll = yield* driver
          .readStatusPoll(remoteConfigRepo, "main", false)
          .pipe(Effect.withTracer(recordSpans));
        assert.isNotNull(withRemotePoll);
        assert.isTrue(withRemotePoll!.details.hasPrimaryRemote);
        assert.notEqual(withRemotePoll!.inputStamp, noRemotePoll!.inputStamp);
        assert.notInclude(spanNames, "GitVcsDriver.listRemoteNames");

        yield* git(cwd, ["checkout", "--detach"]);
        const beforeDetachedCommit = yield* snapshot;
        yield* git(cwd, ["commit", "--allow-empty", "-m", "detached"]);
        assert.notEqual(yield* snapshot, beforeDetachedCommit);

        const head = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* driver.execute({
          operation: "GitVcsDriver.test.git",
          cwd,
          args: ["update-ref", "--stdin"],
          stdin: Array.from(
            { length: 16_000 },
            (_, index) => `create refs/heads/snapshot-${String(index).padStart(5, "0")} ${head}\n`,
          ).join(""),
        });
        yield* git(cwd, ["pack-refs", "--all"]);
        const large = yield* snapshot;
        assert.isNotNull(large);
        assert.isAbove(Buffer.byteLength(large ?? "", "utf8"), 1_000_000);
        assert.equal(yield* snapshot, large);
        yield* git(cwd, ["update-ref", "refs/heads/snapshot-00000", "HEAD~1"]);
        assert.notEqual(yield* snapshot, large);

        assert.isNull(yield* driver.readRefSnapshot(yield* makeTmpDir()));
      }),
    );

    it.effect.each([
      { fetch: "statusDetailsRemote" },
      // Storage cleanup's merge check fetches the default branch on every sweep.
      { fetch: "fetchRemoteTrackingBranch" },
      // Startup pulls each project's default branch.
      { fetch: "pullCurrentBranch" },
    ] as const)("does not start Git auto-maintenance from $fetch", ({ fetch }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["repack", "-d"]);
        yield* writeTextFile(cwd, "second.txt", "second\n");
        yield* git(cwd, ["add", "second.txt"]);
        yield* git(cwd, ["commit", "-m", "second commit"]);
        yield* git(cwd, ["push"]);
        yield* git(cwd, ["repack", "-d"]);
        yield* git(cwd, ["config", "gc.autoPackLimit", "1"]);
        yield* git(cwd, ["config", "gc.autoDetach", "false"]);
        yield* git(cwd, ["config", "maintenance.autoDetach", "false"]);
        // The test template's global config turns auto-maintenance off.
        yield* git(cwd, ["config", "maintenance.auto", "true"]);
        const packCount = git(cwd, ["count-objects", "-v"]).pipe(
          Effect.map((stdout) => stdout.match(/^packs: (\d+)$/m)?.[1]),
        );
        assert.equal(yield* packCount, "2");

        const driver = yield* GitVcsDriver.GitVcsDriver;
        if (fetch === "statusDetailsRemote") yield* driver.statusDetailsRemote(cwd);
        else if (fetch === "pullCurrentBranch") yield* driver.pullCurrentBranch(cwd);
        else
          yield* driver.fetchRemoteTrackingBranch({
            cwd,
            remoteName: "origin",
            remoteBranch: initialBranch,
          });

        assert.equal(yield* packCount, "2");
      }),
    );

    it.effect("returns refreshed upstream status while repacking fetched objects", (ctx) =>
      Effect.gen(function* () {
        if (!gitAtLeast(41))
          return ctx.skip("Needs Git 2.41 or later for a safe geometric repack.");
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        // A fetch of 100 objects or more leaves a pack, as each of these commits does.
        const pileUpPacks = Effect.forEach(Array.from({ length: 51 }), () =>
          git(cwd, ["commit", "--allow-empty", "-m", "fetched"]).pipe(
            Effect.andThen(git(cwd, ["repack", "-d", "-q"])),
          ),
        );
        const packCount = git(cwd, ["count-objects", "-v"]).pipe(
          Effect.map((stdout) => Number(stdout.match(/^packs: (\d+)$/m)?.[1])),
        );
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const repackStarted = yield* Deferred.make<void>();
        const releaseRepack = yield* Deferred.make<void>();
        const repackExits = yield* Queue.unbounded<number>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              !ChildProcess.isStandardCommand(command) ||
              !command.args.includes("--geometric=2")
            ) {
              return yield* delegate.spawn(command);
            }
            yield* Deferred.succeed(repackStarted, undefined);
            yield* Deferred.await(releaseRepack);
            const handle = yield* delegate.spawn(command);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(Effect.tap((code) => Queue.offer(repackExits, code))),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* pileUpPacks;
        yield* git(cwd, ["push", "origin", "HEAD"]);
        yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
        yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);

        const status = yield* driver.statusDetailsRemote(cwd).pipe(Effect.forkChild);
        yield* Deferred.await(repackStarted);
        assert.equal((yield* Fiber.join(status)).behindCount, 1);
        yield* Deferred.succeed(releaseRepack, undefined);
        assert.equal(yield* Queue.take(repackExits), 0);
        assert.isAtMost(yield* packCount, 2);

        // A repack that cannot get under the limit must not run again on every poll.
        yield* pileUpPacks;
        yield* TestClock.adjust("1 minute");
        yield* driver.statusDetailsRemote(cwd);
        assert.isAtLeast(yield* packCount, 51);
        yield* TestClock.adjust("1 hour");
        yield* driver.statusDetailsRemote(cwd);
        assert.equal(yield* Queue.take(repackExits), 0);
        assert.isAtMost(yield* packCount, 2);
        yield* git(cwd, ["fsck", "--strict"]);
      }),
    );

    // regression: #56907 a server protected at a low OOM score handed it to its background repack
    it.effect(
      "runs the background repack no more protected from the OOM killer than an agent",
      (ctx) =>
        Effect.gen(function* () {
          if ((yield* HostProcess.Platform) !== "linux") return ctx.skip("Linux OOM scores only.");
          if (!gitAtLeast(41))
            return ctx.skip("Needs Git 2.41 or later for a safe geometric repack.");
          const ownScore = Number(NodeFS.readFileSync("/proc/self/oom_score_adj", "utf8"));
          if (ownScore >= AGENT_OOM_SCORE_ADJ)
            return ctx.skip("Inheriting this process's score would already pass.");
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", initialBranch]);
          yield* Effect.forEach(Array.from({ length: 51 }), () =>
            git(cwd, ["commit", "--allow-empty", "-m", "fetched"]).pipe(
              Effect.andThen(git(cwd, ["repack", "-d", "-q"])),
            ),
          );
          yield* git(cwd, ["push", "origin", "HEAD"]);
          yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
          yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);

          // Records the score the repack's Git runs at; exec keeps it.
          const env = yield* HostProcess.Environment;
          const realGit = (env.PATH ?? "")
            .split(NodePath.delimiter)
            .map((directory) => NodePath.join(directory, "git"))
            .find((candidate) => NodeFS.existsSync(candidate));
          assert.isDefined(realGit);
          const bin = yield* makeTmpDir("git-oom-score-");
          const scoreFile = NodePath.join(bin, "repack-score");
          NodeFS.writeFileSync(
            NodePath.join(bin, "git"),
            `#!/bin/sh\ncase " $* " in *" repack "*) cat /proc/$$/oom_score_adj > '${scoreFile}';; esac\nexec '${realGit}' "$@"\n`,
            { mode: 0o755 },
          );
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const repackExits = yield* Queue.unbounded<number>();
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const handle = yield* delegate.spawn(command);
              if (
                !ChildProcess.isStandardCommand(command) ||
                !command.args.some(
                  (arg) => typeof arg === "string" && arg.includes("--geometric=2"),
                )
              ) {
                return handle;
              }
              return ChildProcessSpawner.makeHandle({
                ...handle,
                exitCode: handle.exitCode.pipe(
                  Effect.tap((code) => Queue.offer(repackExits, code)),
                ),
              });
            }),
          );
          const shimmedGit = Effect.provideService(HostProcess.Environment, {
            ...env,
            PATH: `${bin}${NodePath.delimiter}${env.PATH}`,
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            shimmedGit,
          );

          yield* driver.statusDetailsRemote(cwd).pipe(shimmedGit);
          assert.equal(yield* Queue.take(repackExits), 0);
          assert.isAtLeast(Number(NodeFS.readFileSync(scoreFile, "utf8")), AGENT_OOM_SCORE_ADJ);
        }),
    );

    it.effect("leaves FETCH_HEAD to the user's own pulls in background upstream fetches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const updater = yield* makeTmpDir("git-vcs-driver-updater-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);

        yield* git(updater, ["clone", remote, "."]);
        yield* git(updater, ["config", "user.email", "test@test.com"]);
        yield* git(updater, ["config", "user.name", "Test"]);
        yield* writeTextFile(updater, "remote.txt", "remote\n");
        yield* git(updater, ["add", "remote.txt"]);
        yield* git(updater, ["commit", "-m", "remote commit"]);
        yield* git(updater, ["push", "origin", initialBranch]);
        const fetchHeadPath = (yield* Path.Path).join(cwd, ".git", "FETCH_HEAD");
        assert.equal(NodeFS.existsSync(fetchHeadPath), false);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

        assert.equal(status.behindCount, 1);
        assert.equal(
          NodeFS.existsSync(fetchHeadPath),
          false,
          "background status fetch wrote .git/FETCH_HEAD, which an overlapping `git pull` merges from",
        );
      }),
    );

    // Cutting a transfer short takes a shell `upload-pack` wrapper.
    describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "background upstream fetch objects",
      () => {
        it.effect.each([
          { transfer: "cut short", unpackLimit: "1", behindCount: 0 },
          { transfer: "complete as a pack", unpackLimit: "1", behindCount: 1 },
          { transfer: "complete as loose objects", unpackLimit: "100", behindCount: 1 },
          { transfer: "followed by a push", unpackLimit: "100", behindCount: 1 },
        ] as const)(
          "leaves only finished objects after a background upstream fetch that is $transfer",
          ({ transfer, unpackLimit, behindCount }) =>
            Effect.gen(function* () {
              const path = yield* Path.Path;
              const cwd = yield* makeTmpDir();
              const remote = yield* makeTmpDir("git-vcs-driver-remote-");
              const updater = yield* makeTmpDir("git-vcs-driver-updater-");
              const { initialBranch } = yield* initRepoWithCommit(cwd);
              yield* git(remote, ["init", "--bare"]);
              yield* git(cwd, ["remote", "add", "origin", remote]);
              yield* git(cwd, ["push", "-u", "origin", initialBranch]);

              yield* git(updater, ["clone", remote, "."]);
              yield* git(updater, ["config", "user.email", "test@test.com"]);
              yield* git(updater, ["config", "user.name", "Test"]);
              const incompressible = new Uint8Array(150_000);
              for (let index = 0, state = 1; index < incompressible.length; index++) {
                state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
                incompressible[index] = state >>> 16;
              }
              NodeFS.writeFileSync(path.join(updater, "remote.bin"), incompressible);
              yield* git(updater, ["add", "remote.bin"]);
              yield* git(updater, ["commit", "-m", "remote commit"]);
              yield* git(updater, ["push", "origin", initialBranch]);
              NodeFS.writeFileSync(path.join(updater, "pushed.bin"), incompressible.reverse());
              yield* git(updater, ["add", "pushed.bin"]);
              yield* git(updater, ["commit", "-m", "pushed between connections"]);
              yield* git(updater, ["push", "origin", "HEAD:refs/pending/push"]);

              // The first transfer is whole and the branch may move right after it. The refs move
              // to what was downloaded and must not point at the push: nothing has put those
              // objects in the repository.
              const served = path.join(remote, "served");
              if (transfer === "cut short") NodeFS.writeFileSync(served, "");
              const push =
                transfer === "followed by a push"
                  ? `git --git-dir='${remote}' update-ref refs/heads/${initialBranch} refs/pending/push;`
                  : "";
              const later =
                transfer === "followed by a push" ? "" : "| dd bs=1 count=50000 2>/dev/null";
              yield* git(cwd, [
                "config",
                "remote.origin.uploadpack",
                `f() { if [ -e '${served}' ]; then git upload-pack "$@" ${later}; else : > '${served}'; git upload-pack "$@"; ${push} fi; }; f`,
              ]);
              yield* git(cwd, ["config", "fetch.unpackLimit", unpackLimit]);
              const objects = path.join(cwd, ".git", "objects");
              NodeFS.writeFileSync(path.join(objects, "pack", "tmp_pack_other"), "another fetch");

              const driver = yield* GitVcsDriver.GitVcsDriver;
              const status = yield* driver.statusDetailsRemote(cwd);

              assert.equal(status.behindCount, behindCount);
              if (transfer === "followed by a push") {
                // Meeting a remote that moved is expected, so the next poll catches up on time.
                yield* TestClock.adjust(Duration.seconds(16));
                assert.equal((yield* driver.statusDetailsRemote(cwd)).behindCount, 2);
              }
              assert.deepEqual(
                [...NodeFS.readdirSync(objects), ...NodeFS.readdirSync(path.join(objects, "pack"))]
                  .filter((name) => name.startsWith("tmp_"))
                  .toSorted(),
                ["tmp_pack_other"],
              );
            }),
        );
        it.effect("prunes a branch that a nested branch of the same name replaces", () =>
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            const remote = yield* makeTmpDir("git-vcs-driver-remote-");
            const updater = yield* makeTmpDir("git-vcs-driver-updater-");
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            yield* git(remote, ["init", "--bare"]);
            yield* git(cwd, ["remote", "add", "origin", remote]);
            yield* git(cwd, ["push", "-u", "origin", initialBranch, `${initialBranch}:topic`]);
            yield* git(cwd, ["config", "fetch.prune", "true"]);

            yield* git(updater, ["clone", remote, "."]);
            yield* git(updater, ["config", "user.email", "test@test.com"]);
            yield* git(updater, ["config", "user.name", "Test"]);
            yield* writeTextFile(updater, "remote.txt", "remote\n");
            yield* git(updater, ["add", "remote.txt"]);
            yield* git(updater, ["commit", "-m", "remote commit"]);
            yield* git(updater, ["push", "origin", initialBranch, ":topic"]);
            yield* git(updater, ["push", "origin", "HEAD:refs/heads/topic/sub"]);
            const remoteTip = yield* git(updater, ["rev-parse", "HEAD"]);

            yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

            assert.equal(
              yield* git(cwd, [
                "for-each-ref",
                "--format=%(objectname) %(refname)",
                `refs/remotes/origin/${initialBranch}`,
                "refs/remotes/origin/topic",
              ]),
              `${remoteTip} refs/remotes/origin/${initialBranch}\n${remoteTip} refs/remotes/origin/topic/sub`,
            );
          }),
        );

        it.effect("catches up with a remote whose other branches move on every connection", () =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const cwd = yield* makeTmpDir();
            const remote = yield* makeTmpDir("git-vcs-driver-remote-");
            const updater = yield* makeTmpDir("git-vcs-driver-updater-");
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            yield* git(remote, ["init", "--bare"]);
            yield* git(cwd, ["remote", "add", "origin", remote]);
            yield* git(cwd, ["push", "-u", "origin", initialBranch]);

            yield* git(updater, ["clone", remote, "."]);
            yield* git(updater, ["config", "user.email", "test@test.com"]);
            yield* git(updater, ["config", "user.name", "Test"]);
            yield* writeTextFile(updater, "remote.txt", "remote\n");
            yield* git(updater, ["add", "remote.txt"]);
            yield* git(updater, ["commit", "-m", "remote commit"]);
            yield* git(updater, ["push", "origin", initialBranch]);
            const remoteTip = (yield* git(updater, ["rev-parse", "HEAD"])).trim();

            // A remote with many active branches: some branch moves after every connection.
            yield* git(cwd, [
              "config",
              "remote.origin.uploadpack",
              `f() { git upload-pack "$@"; GIT_AUTHOR_NAME=x GIT_AUTHOR_EMAIL=x GIT_COMMITTER_NAME=x GIT_COMMITTER_EMAIL=x git --git-dir='${remote}' update-ref refs/heads/busy "$(echo $$ | git --git-dir='${remote}' commit-tree ${remoteTip}^{tree})"; }; f`,
            ]);
            yield* git(cwd, ["config", "fetch.unpackLimit", "1"]);
            const packDirectory = path.join(cwd, ".git", "objects", "pack");
            const driver = yield* GitVcsDriver.GitVcsDriver;

            for (let poll = 0; poll < 3; poll++) {
              yield* driver.statusDetailsRemote(cwd);
              yield* TestClock.adjust("20 minutes");
            }

            assert.equal(
              (yield* git(cwd, ["rev-parse", `refs/remotes/origin/${initialBranch}`])).trim(),
              remoteTip,
              "the tracking ref never reached the remote's branch",
            );
            const packsHoldingRemoteCommit = yield* Effect.forEach(
              NodeFS.readdirSync(packDirectory).filter((name) => name.endsWith(".idx")),
              (index) => git(cwd, ["verify-pack", "-v", path.join(packDirectory, index)]),
            ).pipe(
              Effect.map((listings) => listings.filter((listing) => listing.includes(remoteTip))),
            );
            assert.lengthOf(
              packsHoldingRemoteCommit,
              1,
              "every poll downloaded the remote's commit again",
            );
          }),
        );

        it.effect("backs off when the ref-moving fetch keeps failing after a good download", () =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const cwd = yield* makeTmpDir();
            const remote = yield* makeTmpDir("git-vcs-driver-remote-");
            const updater = yield* makeTmpDir("git-vcs-driver-updater-");
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            yield* git(remote, ["init", "--bare"]);
            yield* git(cwd, ["remote", "add", "origin", remote]);
            yield* git(cwd, ["push", "-u", "origin", initialBranch]);
            yield* git(updater, ["clone", remote, "."]);
            yield* git(updater, ["config", "user.email", "test@test.com"]);
            yield* git(updater, ["config", "user.name", "Test"]);
            yield* writeTextFile(updater, "remote.txt", "remote\n");
            yield* git(updater, ["add", "remote.txt"]);
            yield* git(updater, ["commit", "-m", "remote commit"]);
            yield* git(updater, ["push", "origin", initialBranch]);
            const served = path.join(remote, "served.log");
            yield* git(cwd, [
              "config",
              "remote.origin.uploadpack",
              `f() { echo >> '${served}'; git upload-pack "$@"; }; f`,
            ]);
            // A stale lock refuses the ref update every time, while downloads keep succeeding.
            NodeFS.writeFileSync(
              path.join(cwd, ".git", "refs", "remotes", "origin", `${initialBranch}.lock`),
              "",
            );
            const connections = () => NodeFS.readFileSync(served, "utf8").length;
            // Force the two-step sealed-fetch fallback path (as on a noexec mount or Git < 2.28).
            const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
            const noexec = ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                if (
                  ChildProcess.isStandardCommand(command) &&
                  command.command.endsWith("reference-transaction") &&
                  NodeFS.existsSync(command.command)
                ) {
                  NodeFS.chmodSync(command.command, 0o644);
                }
                return yield* delegate.spawn(command);
              }),
            );
            const driver = yield* makeGitVcsDriverCore().pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noexec),
            );

            yield* driver.statusDetailsRemote(cwd);
            assert.equal(connections(), 2);
            yield* TestClock.adjust(Duration.seconds(16));
            yield* driver.statusDetailsRemote(cwd);
            assert.equal(connections(), 4);
            yield* TestClock.adjust(Duration.seconds(16));
            yield* driver.statusDetailsRemote(cwd);
            assert.equal(connections(), 4);
          }),
        );

        it.effect(
          "keeps the remote branch on objects the repository holds when a dumb HTTP remote moves between fetches",
          () =>
            Effect.gen(function* () {
              const path = yield* Path.Path;
              const cwd = yield* makeTmpDir();
              const remote = yield* makeTmpDir("git-vcs-driver-remote-");
              const updater = yield* makeTmpDir("git-vcs-driver-updater-");
              const { initialBranch } = yield* initRepoWithCommit(cwd);
              yield* git(remote, ["init", "--bare"]);
              NodeChildProcess.execFileSync("git", [
                "--git-dir",
                remote,
                "config",
                "receive.unpackLimit",
                "100",
              ]);
              yield* git(cwd, ["remote", "add", "origin", remote]);
              yield* git(cwd, ["push", "-u", "origin", initialBranch]);
              yield* git(updater, ["clone", remote, "."]);
              yield* git(updater, ["config", "user.email", "test@test.com"]);
              yield* git(updater, ["config", "user.name", "Test"]);
              yield* writeTextFile(updater, "remote.txt", "remote\n");
              yield* git(updater, ["add", "remote.txt"]);
              yield* git(updater, ["commit", "-m", "remote commit"]);
              yield* git(updater, ["push", "origin", initialBranch]);
              yield* writeTextFile(updater, "pushed.txt", "pushed\n");
              yield* git(updater, ["add", "pushed.txt"]);
              yield* git(updater, ["commit", "-m", "pushed between connections"]);
              // Small pushes land loose, so the static walker downloads loose objects.
              yield* git(updater, ["push", "origin", "HEAD:refs/pending/push"]);
              const pending = yield* git(updater, ["rev-parse", "HEAD"]);
              assert.isTrue(
                NodeFS.existsSync(
                  path.join(remote, "objects", pending.slice(0, 2), pending.slice(2)),
                ),
              );
              NodeChildProcess.execFileSync("git", ["--git-dir", remote, "update-server-info"]);

              let refListings = 0;
              const server = yield* Effect.acquireRelease(
                Effect.sync(() =>
                  NodeHttp.createServer((request, response) => {
                    const urlPath = decodeURIComponent((request.url ?? "/").split("?")[0] ?? "/");
                    if (urlPath === "/info/refs" && ++refListings === 2) {
                      NodeChildProcess.execFileSync("git", [
                        "--git-dir",
                        remote,
                        "update-ref",
                        `refs/heads/${initialBranch}`,
                        "refs/pending/push",
                      ]);
                      NodeChildProcess.execFileSync("git", [
                        "--git-dir",
                        remote,
                        "update-server-info",
                      ]);
                    }
                    const file = path.join(remote, path.normalize(urlPath));
                    if (!file.startsWith(remote) || !NodeFS.existsSync(file)) {
                      response.writeHead(404).end();
                      return;
                    }
                    response.writeHead(200, { "content-type": "text/plain" });
                    response.end(NodeFS.readFileSync(file));
                  }),
                ),
                (server) => Effect.sync(() => server.close()),
              );
              yield* Effect.promise(
                () =>
                  new Promise<void>((resolve, reject) => {
                    server.once("error", reject);
                    server.listen(0, "127.0.0.1", resolve);
                  }),
              );
              const address = server.address();
              if (address === null || typeof address === "string") {
                assert.fail("the HTTP fixture has no port");
                return;
              }
              yield* git(cwd, ["remote", "set-url", "origin", `http://127.0.0.1:${address.port}/`]);

              yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

              assert.equal(refListings, 2);
              yield* git(cwd, ["cat-file", "-e", `origin/${initialBranch}^{commit}`]);
              yield* git(cwd, ["fsck", "--connectivity-only"]);
            }),
        );
      },
    );

    it.effect("uses origin HEAD for default-branch detection with a non-origin upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const origin = yield* makeTmpDir("git-vcs-driver-origin-");
        const upstream = yield* makeTmpDir("git-vcs-driver-upstream-");
        yield* initRepoWithCommit(cwd);
        yield* git(origin, ["init", "--bare"]);
        yield* git(upstream, ["init", "--bare"]);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["remote", "add", "origin", origin]);
        yield* git(cwd, ["remote", "add", "upstream", upstream]);
        yield* git(cwd, ["push", "origin", "main"]);
        yield* git(cwd, ["push", "upstream", "main"]);
        yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
        yield* git(cwd, ["checkout", "-b", "release"]);
        yield* writeTextFile(cwd, "release.txt", "release\n");
        yield* git(cwd, ["add", "release.txt"]);
        yield* git(cwd, ["commit", "-m", "release commit"]);
        yield* git(cwd, ["push", "-u", "upstream", "release"]);
        yield* git(cwd, [
          "symbolic-ref",
          "refs/remotes/upstream/HEAD",
          "refs/remotes/upstream/release",
        ]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetailsRemote(cwd);

        assert.equal(status.branch, "release");
        assert.equal(status.upstreamRef, "upstream/release");
        assert.equal(status.isDefaultBranch, false);
      }),
    );

    it.effect("does not report a default branch the remote deleted after the clone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-origin-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["branch", "-M", "development"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "development", "development:main"]);
        yield* git(cwd, ["remote", "set-head", "origin", "development"]);
        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/main"]);
        yield* git(cwd, ["push", "origin", "--delete", "development"]);
        yield* git(cwd, ["fetch", "--prune", "origin"]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const defaultBranch = yield* driver.resolveDefaultBranchName(cwd, "origin");

        assert.notEqual(defaultBranch, "development");
        for (const refName of ["origin/HEAD", "HEAD~1", "main^", "@{-1}", "-", ":/fix"])
          assert.isNull(yield* driver.resolveWorktreeBaseRemote({ cwd, refName }));
        assert.deepEqual(
          yield* driver.resolveWorktreeBaseRemote({ cwd, refName: "feature/a\u00a0b" }),
          { remoteName: "origin", branchName: "feature/a\u00a0b" },
        );
      }),
    );

    it.effect("follows a remote that changed its default branch to one that still exists", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-origin-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "main", "main:develop"]);
        yield* git(cwd, ["remote", "set-head", "origin", "main"]);
        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/develop"]);
        yield* git(cwd, ["fetch", "origin"]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        assert.equal(yield* driver.resolveDefaultBranchName(cwd, "origin"), "main");

        yield* driver.fetchRemote({ cwd, remoteName: "origin" });

        assert.equal(yield* driver.resolveDefaultBranchName(cwd, "origin"), "develop");
      }),
    );

    it.effect("background status fetch moves the default in listed refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-origin-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "main", "main:develop", "main:feature"]);
        yield* git(cwd, ["remote", "set-head", "origin", "main"]);
        yield* git(cwd, ["checkout", "-b", "feature", "--track", "origin/feature"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const isDefault = (refs: ReadonlyArray<VcsRef>, name: string) =>
          refs.find((ref) => ref.name === name)?.isDefault;
        assert.isTrue(isDefault((yield* driver.listRefs({ cwd })).refs, "main"));

        yield* git(remote, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/develop"]);
        yield* driver
          .statusDetailsRemote(cwd)
          .pipe(Effect.provideService(GitVcsDriver.AwaitStatusFetch, true));

        const refs = (yield* driver.listRefs({ cwd })).refs;
        assert.isFalse(isDefault(refs, "main"));
        assert.isTrue(isDefault(refs, "origin/develop"));
      }),
    );

    it.effect.each(["checkout", "bare-backed worktree"] as const)(
      "uses the only remote's HEAD for default-branch detection without origin in a %s",
      (layout) =>
        Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const path = yield* Path.Path;
          const source = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-github-");
          yield* initRepoWithCommit(source);
          yield* git(remote, ["init", "--bare"]);
          yield* git(source, ["branch", "-M", "trunk"]);
          yield* git(source, ["remote", "add", "github", remote]);
          yield* git(source, ["push", "-u", "github", "trunk"]);
          let cwd = source;
          if (layout === "bare-backed worktree") {
            const container = yield* makeTmpDir("git-vcs-driver-bare-");
            const gitDirArgs = ["--git-dir", path.join(container, "repo.git")];
            cwd = path.join(container, "trunk");
            yield* git(container, ["init", "--bare", "repo.git"]);
            yield* git(container, [...gitDirArgs, "config", "user.email", "test@test.com"]);
            yield* git(container, [...gitDirArgs, "config", "user.name", "Test"]);
            yield* git(container, [...gitDirArgs, "remote", "add", "github", remote]);
            yield* git(container, [...gitDirArgs, "fetch", "github"]);
            yield* git(container, [
              ...gitDirArgs,
              "worktree",
              "add",
              "--track",
              "-b",
              "trunk",
              cwd,
              "github/trunk",
            ]);
          }
          yield* git(cwd, [
            "symbolic-ref",
            "refs/remotes/github/HEAD",
            "refs/remotes/github/trunk",
          ]);

          assert.isTrue((yield* driver.statusDetailsLocal(cwd)).isDefaultBranch);
          const remoteStatus = yield* driver.statusDetailsRemote(cwd);
          assert.equal(remoteStatus.defaultBranch, "trunk");
          assert.isTrue(remoteStatus.isDefaultBranch);

          yield* git(cwd, ["remote", "add", "origin", remote]);
          assert.isNull((yield* driver.statusDetailsRemote(cwd)).defaultBranch);
        }),
    );

    it.effect.each([false, true])(
      "makes background and workspace fetches non-interactive (preserve askpass: %s)",
      (preserveAskpass) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const tempDir = yield* makeTmpDir("git-vcs-driver-ssh-env-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const sshLogPath = pathService.join(tempDir, "ssh-env.txt");
          const sshWrapperPath = yield* pathService.fromFileUrl(
            new URL("./testing/GitVcsDriverCore.fixture.sh", import.meta.url),
          );
          // Git runs GIT_SSH_COMMAND through sh, so the checkout path needs shell quoting.
          const shellQuotedSshWrapperPath = `'${sshWrapperPath.replaceAll("'", `'\\''`)}'`;

          yield* git(cwd, ["remote", "add", "origin", "ssh://example.invalid/repo.git"]);
          yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
          yield* git(cwd, ["branch", "--set-upstream-to", `origin/${initialBranch}`]);

          yield* Effect.gen(function* () {
            const driver = yield* GitVcsDriver.GitVcsDriver;
            const expected = [
              "GCM_INTERACTIVE=never",
              `GIT_ASKPASS=${preserveAskpass ? "git-askpass" : ""}`,
              "GIT_TERMINAL_PROMPT=0",
              "SSH_ASKPASS=",
              "SSH_ASKPASS_REQUIRE=never",
            ];
            const readLog = fileSystem
              .readFileString(sshLogPath)
              .pipe(Effect.map((log) => log.trim().split(/\r?\n/)));

            yield* driver.statusDetails(cwd);
            assert.deepEqual(yield* readLog, expected);
            yield* fileSystem.remove(sshLogPath);

            yield* Effect.result(driver.fetchRemote({ cwd, remoteName: "origin" }));
            assert.deepEqual(yield* readLog, expected);
          }).pipe(
            Effect.provideService(HostProcess.Environment, {
              ...(yield* HostProcess.Environment),
              GIT_SSH_COMMAND: shellQuotedSshWrapperPath,
              GCM_INTERACTIVE: "always",
              GIT_ASKPASS: "git-askpass",
              GIT_TERMINAL_PROMPT: "1",
              SSH_ASKPASS: "ssh-askpass",
              SSH_ASKPASS_REQUIRE: "force",
              ONICODE_TEST_SSH_ASKPASS_LOG: sshLogPath,
              ONICODE_GIT_PRESERVE_ASKPASS: preserveAskpass ? "1" : "0",
            }),
          );
        }),
    );

    it.effect("reuses the no-upstream fallback ahead count for default-branch delta", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["checkout", "-b", "feature/no-upstream"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature commit"]);

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.hasUpstream, false);
        assert.equal(status.aheadCount, 1);
        assert.equal(status.behindCount, 0);
        assert.equal(status.aheadOfDefaultCount, 1);
      }),
    );

    it.effect("reports combined staged and unstaged edits to the same file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "feature.ts", "// line one\n");
        yield* git(cwd, ["add", "feature.ts"]);
        yield* git(cwd, ["commit", "-m", "add feature"]);
        yield* writeTextFile(cwd, "feature.ts", "// line one\n// line two\n");
        yield* git(cwd, ["add", "feature.ts"]);
        yield* writeTextFile(cwd, "feature.ts", "// line one\n// line two\n// line three\n");

        const status = yield* (yield* GitVcsDriver.GitVcsDriver).statusDetails(cwd);

        assert.equal(status.isRepo, true);
        assert.equal(status.hasWorkingTreeChanges, true);
        const file = status.workingTree.files.find((f) => f.path === "feature.ts");
        assert.ok(file);
        assert.equal(file.insertions, 2);
        assert.equal(file.deletions, 0);
      }),
    );

    it.effect("reports net file counts from the empty tree on unborn HEAD", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });
        yield* writeTextFile(cwd, "initial.ts", "// first file\n");
        yield* git(cwd, ["add", "initial.ts"]);
        yield* writeTextFile(cwd, "initial.ts", "// edited after staging\n");

        const status = yield* driver.statusDetailsLocal(cwd);

        assert.equal(status.isRepo, true);
        assert.deepStrictEqual(status.workingTree.files, [
          { path: "initial.ts", insertions: 1, deletions: 0 },
        ]);
      }),
    );
  });

  describe("refName operations", () => {
    it.effect("resolves colliding branch names before paginating the mixed ref list", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const name = "origin/topic";
        yield* git(cwd, ["remote", "add", "origin", "."]);
        yield* git(cwd, ["branch", name]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/topic", "HEAD"]);
        yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/topic"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        for (const { options, isRemote, totalCount } of [
          { options: {}, isRemote: false, totalCount: 1 },
          { options: { refKind: "remote" }, isRemote: true, totalCount: 1 },
          { options: { includeMatchingRemoteRefs: true }, isRemote: true, totalCount: 2 },
        ] as const) {
          const first = yield* driver.listRefs({ cwd, query: name, limit: 1, ...options });
          assert.deepEqual(
            first.refs.map((ref) => [ref.name, ref.isRemote]),
            [[name, isRemote]],
          );
          assert.equal(first.totalCount, totalCount);
          if (totalCount === 2) {
            assert.equal(first.nextCursor, 1);
            const next = yield* driver.listRefs({ cwd, query: name, cursor: 1, ...options });
            assert.deepEqual(
              next.refs.map((ref) => [ref.name, ref.isRemote]),
              [[name, false]],
            );
          } else {
            assert.isNull(first.nextCursor);
          }
        }
      }),
    );

    it.effect("lists root and upstream metadata and optionally includes matching remote refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["remote", "add", "team/upstream", remote]);
        yield* git(cwd, ["push", "team/upstream", "HEAD:refs/heads/feature/a"]);
        yield* git(cwd, ["branch", "--track", "feature/a", "team/upstream/feature/a"]);
        yield* git(cwd, ["branch", "--no-track", "local-only"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const deduplicated = yield* driver.listRefs({ cwd });
        assert.equal(
          deduplicated.refs.some((ref) => ref.name === `origin/${initialBranch}`),
          false,
        );

        const worktreePath = yield* makeTmpDir("git-vcs-driver-worktree-");
        yield* git(cwd, ["worktree", "add", worktreePath, "feature/a"]);
        yield* writeTextFile(worktreePath, "packages/app/file.txt", "nested project\n");
        const pathService = yield* Path.Path;
        const nestedCwd = pathService.join(worktreePath, "packages", "app");
        const complete = yield* driver.listRefs({
          cwd: nestedCwd,
          includeMatchingRemoteRefs: true,
        });
        const untracked = complete.refs.find((ref) => ref.name === "local-only");
        assert.ok(untracked);
        assert.equal("upstreamRef" in untracked, false);
        assert.deepEqual(decodeVcsRef(untracked), untracked);
        assert.equal(
          complete.refs.some((ref) => ref.name === initialBranch),
          true,
        );
        assert.equal(
          complete.refs.some((ref) => ref.name === `origin/${initialBranch}`),
          true,
        );

        const remoteOnly = yield* driver.listRefs({
          cwd,
          includeMatchingRemoteRefs: true,
          refKind: "remote",
          limit: 1,
        });
        assert.equal(remoteOnly.refs.length, 1);
        assert.equal(remoteOnly.refs[0]?.name, `origin/${initialBranch}`);
        assert.equal(remoteOnly.refs[0]?.isRemote, true);

        const tracked = complete.refs.find((ref) => ref.name === "feature/a");
        assert.ok(tracked);
        assert.deepEqual(decodeVcsRef(tracked), {
          ...tracked,
          upstreamRef: "refs/remotes/team/upstream/feature/a",
        });
        const aliasCwd = pathService.join(cwd, "worktree-alias");
        NodeFS.symlinkSync(worktreePath, aliasCwd, "junction");
        const aliased = yield* driver.listRefs({ cwd: aliasCwd });
        const expected = [
          { ...complete, isAtRepositoryRoot: false },
          { ...aliased, isAtRepositoryRoot: true },
        ];
        assert.deepEqual([complete, aliased], expected);
        assert.deepEqual(
          [decodeVcsListRefsResult(complete), decodeVcsListRefsResult(aliased)],
          expected,
        );
      }),
    );

    it.effect.each(["trunk", "feature/memo\u3000", "\u00a0release"])(
      "marks the origin default ref %s as default when no local copy exists",
      (defaultBranch) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          yield* initRepoWithCommit(cwd);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["branch", "-M", defaultBranch]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", defaultBranch]);
          yield* git(cwd, ["remote", "set-head", "origin", defaultBranch]);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const localStatus = yield* driver.statusDetails(cwd);
          const remoteStatus = yield* driver.statusDetailsRemote(cwd);
          for (const status of [localStatus, remoteStatus]) {
            assert.equal(status.branch, defaultBranch);
            assert.equal(status.upstreamRef, `origin/${defaultBranch}`);
            assert.isTrue(status.isDefaultBranch);
          }

          yield* git(cwd, ["checkout", "-b", "feature/only-local"]);
          yield* git(cwd, ["branch", "-D", defaultBranch]);

          const refs = yield* driver.listRefs({ cwd });
          const remoteDefault = refs.refs.find((ref) => ref.name === `origin/${defaultBranch}`);
          assert.equal(remoteDefault?.isRemote, true);
          assert.equal(remoteDefault?.isDefault, true);
        }),
    );

    it.effect("preserves exact custom names and refuses collisions without a suffix", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createRef({ cwd, refName: "Julius/ABC-123" });
        const caseVariant = yield* driver
          .createRef({ cwd, refName: "julius/abc-123" })
          .pipe(Effect.flip);
        assert.equal(caseVariant.detail, "A branch named 'Julius/ABC-123' already exists.");
        assert.sameMembers(yield* driver.listLocalBranchNames(cwd), [
          initialBranch,
          "Julius/ABC-123",
        ]);
        const failed = yield* driver
          .renameBranch({
            cwd,
            oldBranch: initialBranch,
            newBranch: "Julius/ABC-123",
            exactName: true,
          })
          .pipe(Effect.exit);
        assert.equal(failed._tag, "Failure");
        const renamedToVariant = yield* driver
          .renameBranch({
            cwd,
            oldBranch: initialBranch,
            newBranch: "julius/abc-123",
            exactName: true,
          })
          .pipe(Effect.flip);
        assert.equal(renamedToVariant.detail, "A branch named 'Julius/ABC-123' already exists.");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: initialBranch,
          newBranch: "Julius/ABC-124.v2",
          exactName: true,
        });
        assert.equal(renamed.branch, "Julius/ABC-124.v2");
        // A search page leads with the exact name, ahead of the current branch that also matches.
        yield* driver.createRef({ cwd, refName: "Julius/ABC-123-wip", switchRef: true });
        const page = yield* driver.listRefs({
          cwd,
          refresh: true,
          query: "julius/abc-123",
          limit: 1,
        });
        assert.equal(page.refs[0]?.name, "Julius/ABC-123");
        // Packed, so Git's own existence check is case-sensitive even on macOS.
        const remote = yield* makeTmpDir("git-remote-case-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/julius/abc-123"]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["pack-refs", "--all"]);
        const tracked = yield* driver
          .switchRef({ cwd, refName: "origin/julius/abc-123" })
          .pipe(Effect.flip);
        assert.equal(tracked.detail, "A branch named 'Julius/ABC-123' already exists.");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "Julius/ABC-123-wip");
      }),
    );

    it.effect("still names the branch after 101 earlier runs left the same name behind", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A recurring scheduled task generates the same name on every run; each run's worktree is
        // removed but its renamed branch, with no worktree and no commits of its own, stays behind.
        yield* git(cwd, ["branch", "onicode/run-nightly-sync"]);
        for (let suffix = 1; suffix <= 100; suffix += 1) {
          yield* git(cwd, ["branch", `onicode/run-nightly-sync-${suffix}`]);
        }
        yield* git(cwd, ["checkout", "-b", "onicode/5d81e54a"]);

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "onicode/5d81e54a",
          newBranch: "onicode/run-nightly-sync",
        });

        assert.match(renamed.branch, /^onicode\/run-nightly-sync/);
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), renamed.branch);
      }),
    );

    it.effect.each(["onicode", "Onicode"])(
      "flattens a generated name when parent %s blocks it",
      (parent) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          // A local `onicode` branch is why launches start on the flat `onicode-<hex>` temporary branch.
          yield* git(cwd, ["branch", parent]);
          yield* git(cwd, ["checkout", "-b", "onicode-abcd1234"]);
          yield* git(cwd, ["branch", "onicode-fix-login"]);

          const renamed = yield* driver.renameBranch({
            cwd,
            oldBranch: "onicode-abcd1234",
            newBranch: "onicode/fix-login",
          });

          assert.equal(renamed.branch, "onicode-fix-login-1");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), "onicode-fix-login-1");
        }),
    );

    it.effect.each(["onicode-fix-login/child", "Onicode-Fix-Login/child", "Onicode-FIX-LOGIN"])(
      "skips a flattened name blocked by %s",
      (occupied) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "onicode"]);
          yield* git(cwd, ["checkout", "-b", "onicode-abcd1234"]);
          yield* git(cwd, ["branch", occupied]);

          const renamed = yield* driver.renameBranch({
            cwd,
            oldBranch: "onicode-abcd1234",
            newBranch: "onicode/fix-login",
          });

          assert.equal(renamed.branch, "onicode-fix-login-1");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), "onicode-fix-login-1");
        }),
    );

    it.effect.each(["rename", "createWorktree"] as const)(
      "preserves a concurrent creator's branch when %s loses the atomic ref operation",
      (operation) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const expected = yield* git(cwd, [
            "commit-tree",
            "HEAD^{tree}",
            "-m",
            "concurrent winner",
          ]);
          const original = yield* GitVcsDriver.GitVcsDriver;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          let claimed = false;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                !claimed &&
                ChildProcess.isStandardCommand(command) &&
                command.args[0] === "branch" &&
                command.args.includes(operation === "rename" ? "-m" : "--no-track")
              ) {
                claimed = true;
                yield* original
                  .execute({
                    cwd,
                    operation: "test.concurrentCreator",
                    args: ["update-ref", "refs/heads/topic", expected, ""],
                  })
                  .pipe(Effect.orDie);
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const result = yield* (
            operation === "rename"
              ? driver
                  .renameBranch({ cwd, oldBranch: initialBranch, newBranch: "topic" })
                  .pipe(Effect.asVoid)
              : driver
                  .createWorktree({
                    cwd,
                    refName: initialBranch,
                    newRefName: "topic",
                    path: NodePath.join(cwd, "checkout"),
                  })
                  .pipe(Effect.asVoid)
          ).pipe(Effect.result);
          assert.isTrue(claimed);
          assert.isTrue(Result.isFailure(result));
          assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/topic"]), expected);
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        }),
    );

    it.effect.each(["untracked", "other-remote"] as const)(
      "refuses a remote switch that collides with a local branch (%s)",
      (tracking) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", remote]);
          yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/feature"]);
          yield* git(cwd, ["fetch", "upstream"]);
          yield* git(cwd, ["checkout", "--no-track", "-b", "feature"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Local work"]);
          if (tracking === "other-remote") {
            yield* git(cwd, ["remote", "add", "origin", remote]);
            yield* git(cwd, ["fetch", "origin"]);
            yield* git(cwd, ["branch", "--set-upstream-to=origin/feature", "feature"]);
          }
          const featureHead = yield* git(cwd, ["rev-parse", "feature"]);
          const upstream = yield* git(cwd, [
            "for-each-ref",
            "--format=%(upstream)",
            "refs/heads/feature",
          ]);
          yield* git(cwd, ["checkout", initialBranch]);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "README.md", "Uncommitted work\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const result = yield* driver
            .switchRef({ cwd, refName: "upstream/feature" })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(result));
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
          assert.equal(yield* git(cwd, ["rev-parse", "feature"]), featureHead);
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(upstream)", "refs/heads/feature"]),
            upstream,
          );
          assert.equal(
            yield* (yield* FileSystem.FileSystem).readFileString(
              (yield* Path.Path).join(cwd, "README.md"),
            ),
            "Uncommitted work\n",
          );
          // Selecting the existing local branch remains an explicit, attached checkout.
          assert.equal((yield* driver.switchRef({ cwd, refName: "feature" })).refName, "feature");
          assert.equal(yield* git(cwd, ["symbolic-ref", "HEAD"]), "refs/heads/feature");
        }),
    );

    it.effect(
      "tracks the real branch name and refuses local collisions for remotes containing slashes",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const slashedRemote = yield* makeTmpDir("git-remote-slashed-");
          yield* git(slashedRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "team/origin", slashedRemote]);
          yield* git(cwd, ["push", "team/origin", "HEAD:refs/heads/feature/demo"]);
          yield* git(cwd, ["push", "team/origin", "HEAD:refs/heads/conflict"]);
          yield* git(cwd, ["fetch", "team/origin"]);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const switched = yield* driver.switchRef({ cwd, refName: "team/origin/feature/demo" });

          assert.equal(switched.refName, "feature/demo");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), "feature/demo");
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(upstream)", "refs/heads/feature/demo"]),
            "refs/remotes/team/origin/feature/demo",
          );
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads/origin"]),
            "",
          );

          yield* git(cwd, ["checkout", "--no-track", "-b", "conflict"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Local conflict work"]);
          yield* git(cwd, ["checkout", initialBranch]);

          const conflicted = yield* driver
            .switchRef({ cwd, refName: "team/origin/conflict" })
            .pipe(Effect.flip);

          assert.equal(conflicted.reason, "branch_already_exists");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads/origin"]),
            "",
          );
        }),
    );

    it.effect("rejects a missing branch without restoring a matching dirty file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "obsolete-branch", "original\n");
        yield* git(cwd, ["add", "obsolete-branch"]);
        yield* git(cwd, ["commit", "-m", "tracked file"]);
        yield* git(cwd, ["branch", "obsolete-branch"]);
        yield* git(cwd, ["branch", "-D", "obsolete-branch"]);
        yield* writeTextFile(cwd, "obsolete-branch", "uncommitted work\n");

        const result = yield* driver
          .switchRef({ cwd, refName: "obsolete-branch" })
          .pipe(Effect.result);

        assert.equal(result._tag, "Failure");
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        assert.equal(
          yield* fileSystem.readFileString(path.join(cwd, "obsolete-branch")),
          "uncommitted work\n",
        );
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
    );

    it.effect("explains how to proceed when local changes block a branch switch", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "example.txt", "main\n");
        yield* git(cwd, ["add", "example.txt"]);
        yield* git(cwd, ["commit", "-m", "main example"]);
        yield* git(cwd, ["checkout", "-q", "-b", "feature"]);
        yield* writeTextFile(cwd, "example.txt", "feature\n");
        yield* git(cwd, ["commit", "-am", "feature example"]);
        yield* git(cwd, ["checkout", "-q", initialBranch]);
        yield* writeTextFile(cwd, "example.txt", "uncommitted work\n");

        const error = yield* driver.switchRef({ cwd, refName: "feature" }).pipe(Effect.flip);

        assert.match(error.detail, /local changes/i);
        assert.match(error.detail, /commit|stash|discard/i);
        assert.equal(error.reason, "local_changes_would_be_overwritten");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
    );

    it.effect("treats ref names that look like options as ref names", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature", "HEAD:refs/heads/-M"]);
        // Git refuses such branch names, but update-ref writes them, here tracking origin/feature.
        yield* git(cwd, ["update-ref", "refs/heads/-f", "HEAD"]);
        yield* git(cwd, ["config", "branch.-f.remote", "origin"]);
        yield* git(cwd, ["config", "branch.-f.merge", "refs/heads/feature"]);
        yield* git(cwd, ["branch", "keep"]);
        yield* writeTextFile(cwd, "README.md", "uncommitted work\n");
        const branches = yield* driver.listLocalBranchNames(cwd);
        const worktrees = yield* makeTmpDir("git-worktrees-");

        yield* driver.switchRef({ cwd, refName: "-f" }).pipe(Effect.flip);
        yield* driver.switchRef({ cwd, refName: "origin/feature" }).pipe(Effect.flip);
        yield* driver.createRef({ cwd, refName: "--list" }).pipe(Effect.flip);
        for (const [refName, newRefName] of [
          ["--detach", undefined],
          ["-M", undefined],
          ["-M", "renamed"],
          ["-D", "keep"],
          ["keep", "-M"],
          ["keep", "-D"],
        ] as const) {
          yield* driver
            .createWorktree({
              cwd,
              path: pathService.join(worktrees, "wt"),
              refName,
              ...(newRefName ? { newRefName } : {}),
            })
            .pipe(Effect.flip);
        }

        assert.equal(
          yield* fileSystem.readFileString(pathService.join(cwd, "README.md")),
          "uncommitted work\n",
        );
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        assert.deepEqual(yield* driver.listLocalBranchNames(cwd), branches);
        assert.isFalse(yield* fileSystem.exists(pathService.join(worktrees, "wt")));

        yield* git(cwd, ["checkout", "-q", "keep"]);
        yield* git(cwd, ["checkout", "-q", initialBranch]);
        assert.equal((yield* driver.switchRef({ cwd, refName: "-" })).refName, "keep");
        const previous = yield* driver.createWorktree({
          cwd,
          path: pathService.join(worktrees, "previous"),
          refName: "-",
        });
        assert.equal(
          yield* git(previous.worktree.path, ["branch", "--show-current"]),
          initialBranch,
        );
        const fromPrevious = yield* driver.createWorktree({
          cwd,
          path: pathService.join(worktrees, "from-previous"),
          refName: "-",
          newRefName: "from-previous",
        });
        assert.equal(
          yield* git(fromPrevious.worktree.path, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", initialBranch]),
        );
      }),
    );
  });

  describe("worktree operations", () => {
    it.effect.each(["current", "legacy"] as const)(
      "preserves another creator's worktree on its new branch at the same path (%s)",
      (version) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const path = NodePath.join(yield* makeTmpDir("git-worktrees-"), "contested");
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const reachedAdd = yield* Deferred.make<void>();
          let paused = false;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                ChildProcess.isStandardCommand(command) &&
                command.args.includes("worktree") &&
                command.args.includes("add")
              ) {
                if (command.args.includes("-h")) {
                  return version === "legacy"
                    ? makeFailedHandle("usage: git worktree add [--lock]")
                    : yield* delegate.spawn(command);
                }
                if (!paused) {
                  paused = true;
                  yield* Deferred.succeed(reachedAdd, undefined);
                  return yield* Effect.never;
                }
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const creator = yield* driver
            .createWorktree({
              cwd,
              path,
              refName: initialBranch,
              newRefName: "contested",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(reachedAdd);
          yield* git(cwd, ["worktree", "add", "--", path, "contested"]);
          yield* writeTextFile(path, "owned-by-B.txt", "keep this work\n");
          yield* Fiber.interrupt(creator);
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), porcelainPath(path));
          assert.equal(yield* git(path, ["branch", "--show-current"]), "contested");
          assert.equal(
            yield* (yield* FileSystem.FileSystem).readFileString(
              NodePath.join(path, "owned-by-B.txt"),
            ),
            "keep this work\n",
          );
          const created = yield* driver.createWorktree({
            cwd,
            path: `${path}-retry`,
            refName: initialBranch,
            newRefName: "retry",
          });
          assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), "retry");
          assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        }),
    );

    it.effect.each(["main", "linked"] as const)(
      "removes its worktree and branch when cancelled before the claim (%s)",
      (checkout) =>
        Effect.gen(function* () {
          const repo = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(repo);
          const cwd =
            checkout === "main"
              ? repo
              : NodePath.join(yield* makeTmpDir("git-linked-"), "checkout");
          if (checkout === "linked") {
            yield* git(repo, ["config", "worktree.useRelativePaths", "true"]);
            yield* git(repo, ["worktree", "add", "--detach", cwd]);
          }
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cancelled ü");
          const hookPath = path.join(repo, ".git/hooks/post-checkout");
          const connected = Promise.withResolvers<void>();
          const sockets = new Set<NodeNet.Socket>();
          const server = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeNet.createServer((socket) => {
                // Cancelling kills the hook with git's process tree, which resets the socket on Windows.
                socket.on("error", () => {});
                sockets.add(socket);
                connected.resolve();
              }),
            ),
            (server) =>
              Effect.sync(() => {
                for (const socket of sockets) socket.destroy();
                server.close();
              }),
          );
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(0, "127.0.0.1", resolve);
              }),
          );
          const address = server.address();
          assert.isTrue(address !== null && typeof address !== "string");
          if (address === null || typeof address === "string") return;
          const gate = path.join(cwd, "hook-gate.cjs");
          yield* fs.writeFileString(
            gate,
            `const s = require('node:net').connect(${address.port}, '127.0.0.1'); s.on('connect', () => process.stderr.write('Updating files:  50% (1/1000)\\n')); s.resume();`,
          );
          yield* writeTextFile(
            repo,
            ".git/hooks/post-checkout",
            `#!/bin/sh\nexec "${process.execPath.replaceAll("\\", "/")}" "${gate.replaceAll("\\", "/")}"\n`,
          );
          yield* fs.chmod(hookPath, 0o755);
          const hookStarted = yield* Deferred.make<void>();
          let claims = 0;
          const input = {
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "onicode/cancel",
          };
          const worktrees = git(cwd, ["worktree", "list", "--porcelain"]);

          const cancelled = yield* driver
            .createWorktree(input, {
              progress: {
                onCheckoutProgress: ({ total }) =>
                  total === 1000 ? Deferred.succeed(hookStarted, undefined) : Effect.void,
                onWorktreeClaimed: () => Effect.sync(() => void claims++),
              },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(hookStarted);
          yield* Effect.promise(() => connected.promise);
          assert.include(yield* worktrees, porcelainPath(worktreePath));
          yield* Fiber.interrupt(cancelled);

          assert.equal(claims, 0);
          assert.notInclude(yield* worktrees, porcelainPath(worktreePath));
          assert.equal(yield* git(cwd, ["branch", "--list", "onicode/cancel"]), "");
          assert.isFalse(yield* fs.exists(worktreePath));

          // A retry gets the same path and branch, and a claimed worktree outlives a later cancel.
          yield* fs.remove(hookPath);
          const claimed = yield* Deferred.make<void>();
          const retry = yield* driver
            .createWorktree(input, {
              progress: { onWorktreeClaimed: () => Deferred.succeed(claimed, undefined) },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(claimed);
          yield* Fiber.interrupt(retry);
          assert.include(yield* worktrees, porcelainPath(worktreePath));
          assert.notInclude(yield* worktrees, "locked");
          assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "onicode/cancel");
        }),
    );

    it.effect("uses parallel checkout without skipping filters or hooks", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "filter.test.smudge", "sed s/original/filtered/g"]);
        yield* writeTextFile(cwd, ".gitattributes", "asset.txt filter=test\n");
        yield* writeTextFile(cwd, "asset.txt", "original\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "filtered asset"]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\ngit config checkout.workers > checkout-workers\nexit 0\n",
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "parallel");

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/parallel",
          baseRefName: initialBranch,
        });

        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        assert.equal(yield* fs.readFileString(path.join(worktreePath, "checkout-workers")), "0\n");
        assert.equal(yield* fs.readFileString(path.join(worktreePath, "asset.txt")), "filtered\n");
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(
          yield* git(cwd, ["config", "branch.feature/parallel.oni-merge-base"]),
          initialBranch,
        );
        for (const [configured, expected] of [
          ["1", "1"],
          ["", "0"],
        ] as const) {
          yield* git(cwd, ["config", "checkout.workers", configured]);
          const configuredPath = path.join(yield* makeTmpDir("git-worktrees-"), "configured");
          yield* driver.createWorktree({
            cwd,
            path: configuredPath,
            refName: initialBranch,
            newRefName: `feature/configured-${expected}`,
          });
          assert.equal(
            yield* fs.readFileString(path.join(configuredPath, "checkout-workers")),
            `${expected}\n`,
          );
        }
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          '#!/bin/sh\ngit worktree unlock "$PWD" 2>/dev/null || :\ngit worktree lock --reason user-kept "$PWD"\n',
        );
        const lockedPath = path.join(yield* makeTmpDir("git-worktrees-"), "hook-locked");
        yield* driver.createWorktree({
          cwd,
          path: lockedPath,
          refName: initialBranch,
          newRefName: "feature/hook-locked",
        });
        assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked user-kept");
      }),
    );

    // regression: #27749 hooks inherited the driver's forced LC_ALL=C
    it.effect("runs post-checkout hooks under the server's own locale", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const serverLocale = (yield* HostProcess.Environment).LC_ALL ?? "unset";
        const seenLocale = path.join(yield* makeTmpDir("git-hook-locale-"), "lc-all");
        yield* writeTextFile(
          cwd,
          "hooks/post-checkout",
          `#!/bin/sh\necho "\${LC_ALL-unset}" > '${seenLocale}'\n[ "\${LC_ALL-unset}" = '${serverLocale}' ]\n`,
        );
        yield* fs.chmod(path.join(cwd, "hooks/post-checkout"), 0o755);
        yield* git(cwd, ["config", "core.hooksPath", path.join(cwd, "hooks")]);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locale");

        const result = yield* driver
          .createWorktree({ cwd, path: worktreePath, refName: initialBranch, newRefName: "locale" })
          .pipe(Effect.result);

        assert.equal(
          (yield* fs.readFileString(seenLocale)).trim(),
          serverLocale,
          "post-checkout hook should see the server's LC_ALL",
        );
        assert.isTrue(Result.isSuccess(result), "worktree creation failed in the hook");
      }),
    );
    // regression: #25367 a checkout that writes over 1 MB to stderr failed on the output cap
    it.effect.each([false, true])(
      "creates the worktree when git worktree add writes over 1 MB (progress: %s)",
      (withProgress) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(
            cwd,
            ".git/hooks/post-checkout",
            "#!/bin/sh\nhead -c 1100000 /dev/zero | tr '\\0' x >&2\nexit 0\n",
          );
          yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "noisy");

          const result = yield* driver
            .createWorktree(
              { cwd, path: worktreePath, refName: initialBranch, newRefName: "onicode/noisy" },
              withProgress ? { progress: { onCheckoutProgress: () => Effect.void } } : undefined,
            )
            .pipe(Effect.result);

          assert.isTrue(
            Result.isSuccess(result),
            Result.isFailure(result) ? result.failure.message : "",
          );
          assert.equal(
            yield* git(worktreePath, ["rev-parse", "HEAD"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
        }),
    );
    it.effect("refreshes a new worktree's index once its checkout second is over", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (let file = 0; file < 50; file++) {
          yield* writeTextFile(cwd, `src/file-${file}.txt`, `contents ${file}\n`);
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "more files"]);
        // Git reports the physical path, which a path through a symlinked parent does not match.
        const worktreesDir = yield* fs.realPath(yield* makeTmpDir("git-worktrees-"));
        const alias = path.join(yield* makeTmpDir("git-worktrees-alias-"), "worktrees");
        yield* fs.symlink(worktreesDir, alias);
        const worktreePath = path.join(alias, "fresh");

        // The refresh waits on the clock that stamps the files.
        yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/fresh",
          }),
        );

        // Git re-reads every entry stamped in the index's own second or later.
        const indexPath = path.resolve(
          worktreePath,
          yield* git(worktreePath, ["rev-parse", "--git-path", "index"]),
        );
        const racyEntries = Effect.gen(function* () {
          const indexMtime = Option.getOrThrow((yield* fs.stat(indexPath)).mtime);
          const indexSecond = Math.floor(indexMtime.getTime() / 1000);
          const entrySeconds = Array.from(
            (yield* git(worktreePath, ["ls-files", "--debug"])).matchAll(/^ {2}mtime: (\d+):/gm),
            ([, seconds]) => Number(seconds),
          );
          assert.equal(entrySeconds.length, 51);
          return entrySeconds.filter((seconds) => seconds >= indexSecond);
        });
        // A refresh still inside the checkout's second finishes in the background.
        yield* driver.settleIndexRefresh(path.join(worktreesDir, "fresh"));
        assert.deepEqual(yield* racyEntries, []);
        assert.isFalse(yield* fs.exists(`${indexPath}.oni-refresh`));
        assert.isFalse(yield* fs.exists(`${indexPath}.lock`));
      }),
    );
    it.effect("returns the worktree when its index refresh fails", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // Something else takes the new worktree's index lock as soon as its checkout ends.
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          '#!/bin/sh\ntouch "$(git rev-parse --git-path index).lock"\n',
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locked");

        const created = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/locked",
        });

        assert.equal(created.worktree.path, worktreePath);
        const indexPath = path.resolve(
          worktreePath,
          yield* git(worktreePath, ["rev-parse", "--git-path", "index"]),
        );
        assert.isTrue(yield* fs.exists(`${indexPath}.lock`));
      }),
    );
    it.effect.each(["commit", "short-commit", "tag", "revision"] as const)(
      "creates a worktree from a %s without recording it as a PR base",
      (kind) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["tag", "v1"]);
          const baseRef =
            kind === "commit"
              ? commit
              : kind === "short-commit"
                ? commit.slice(0, 12)
                : kind === "tag"
                  ? "v1"
                  : "HEAD~0";
          const path = yield* Path.Path;
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "revision");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: baseRef,
            newRefName: "feature/revision",
            baseRefName: baseRef,
          });

          assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), commit);
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/revision.oni-merge-base"),
            null,
          );
        }),
    );

    it.effect("explains a new branch that collides with an existing branch namespace", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "werkstatt"]);
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const error = yield* driver
          .createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "conflict"),
            refName: initialBranch,
            newRefName: "werkstatt/baseline",
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "GitCommandError");
        assert.equal(error.operation, "GitVcsDriver.createWorktree.createBranch");
        assert.equal(error.reason, "ref_name_conflict");
      }),
    );

    // regression: #28354 a failed worktree add left its new branch behind and blocked retries
    it.effect("removes the new branch when the worktree cannot be added", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const occupiedPath = yield* makeTmpDir("git-worktrees-");
        yield* writeTextFile(occupiedPath, "existing.txt", "occupied\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const failed = yield* driver
          .createWorktree({
            cwd,
            path: occupiedPath,
            refName: initialBranch,
            newRefName: "onicode/collide",
          })
          .pipe(Effect.result);

        assert.isTrue(Result.isFailure(failed));
        assert.equal(yield* git(cwd, ["branch", "--list", "onicode/collide"]), "");
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "retry");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "onicode/collide",
        });
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "onicode/collide");
      }),
    );

    it.effect("creates parallel worktrees in one repository without racing on its config", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", initialBranch]);
        const path = yield* Path.Path;
        const worktrees = yield* makeTmpDir("git-worktrees-");

        // Git has no lock timeout for .git/config, which every worktree shares: a writer that
        // overlaps another fails, and a branch can then be left without its worktree.
        let configWriters = 0;
        let peakConfigWriters = 0;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const countingSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            const writesConfig =
              (args.includes("worktree") && args.includes("add") && args.includes("-b")) ||
              (args[0] === "branch" &&
                (args[1] === "-m" || args[1]?.startsWith("--set-upstream-to"))) ||
              (args[0] === "config" && !args[1]?.startsWith("-"));
            if (!writesConfig) return yield* delegate.spawn(command);
            configWriters += 1;
            peakConfigWriters = Math.max(peakConfigWriters, configWriters);
            const handle = yield* delegate.spawn(command);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.ensuring(Effect.sync(() => (configWriters -= 1))),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
          Effect.provide(layerServerConfig),
        );
        const branches = Array.from({ length: 8 }, (_, index) => `feature/parallel-${index}`);

        yield* Effect.forEach(
          branches,
          (branch) =>
            driver.createWorktree({
              cwd,
              path: path.join(worktrees, branch.replace("/", "-")),
              refName: `origin/${initialBranch}`,
              newRefName: branch,
              baseRefName: `origin/${initialBranch}`,
            }),
          { concurrency: "unbounded" },
        );
        // Launches rename their temporary branch from inside the new worktree.
        yield* Effect.forEach(
          branches,
          (branch) =>
            driver.renameBranch({
              cwd: path.join(worktrees, branch.replace("/", "-")),
              oldBranch: branch,
              newBranch: `${branch}-renamed`,
              exactName: true,
            }),
          { concurrency: "unbounded" },
        );

        assert.equal(peakConfigWriters, 1);
        for (const branch of branches) {
          const renamed = `${branch}-renamed`;
          assert.equal(yield* git(cwd, ["config", `branch.${renamed}.remote`]), "origin");
          assert.equal(
            yield* git(cwd, ["config", `branch.${renamed}.oni-merge-base-ref`]),
            `refs/remotes/origin/${initialBranch}`,
          );
        }
      }),
    );

    it.effect("gives parallel renames to one generated name distinct branches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A multi-model send launches one worktree per model with the same message, so their
        // generated names often match and the renames can land together.
        const temporaryBranches = ["onicode/aaaa1111", "onicode/bbbb2222", "onicode/cccc3333"];
        yield* Effect.forEach(temporaryBranches, (branch) =>
          driver.createWorktree({
            cwd,
            path: path.join(worktrees, branch.replace("/", "-")),
            refName: initialBranch,
            newRefName: branch,
          }),
        );

        const renamed = yield* Effect.forEach(
          temporaryBranches,
          (branch) =>
            driver.renameBranch({
              cwd: path.join(worktrees, branch.replace("/", "-")),
              oldBranch: branch,
              newBranch: "feat/add-search",
            }),
          { concurrency: "unbounded" },
        );

        assert.deepStrictEqual(renamed.map((result) => result.branch).toSorted(), [
          "feat/add-search",
          "feat/add-search-1",
          "feat/add-search-2",
        ]);
      }),
    );

    it.effect.each(["release/v2", "refs/heads/release/v2", "deadbeef"])(
      "records the branch name when creating a worktree from %s",
      (baseRef) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const baseBranch = baseRef.replace(/^refs\/heads\//, "");
          yield* git(cwd, ["branch", baseBranch]);
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "branch"),
            refName: baseRef,
            newRefName: "feature/branch",
            baseRefName: baseRef,
          });

          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/branch.oni-merge-base"),
            baseBranch,
          );
        }),
    );

    it.effect.each([
      "release/v2",
      "origin/release/v2",
      "refs/remotes/origin/release/v2",
      "origin/release/v2\u3000",
    ])("records a remote-only PR base when creating a worktree from %s", (baseRef) =>
      Effect.gen(function* () {
        const branch = baseRef.replace(/^(refs\/remotes\/)?origin\//, "");
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `HEAD:refs/heads/${branch}`]);
        const commit = yield* git(cwd, ["rev-parse", `origin/${branch}`]);
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "remote");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: commit,
          newRefName: "feature/remote",
          baseRefName: baseRef,
        });

        assert.equal(
          yield* driver.readConfigValue(cwd, "branch.feature/remote.oni-merge-base"),
          branch,
        );
        const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
        const comparisonBase = preview.sources.find(
          (source) => source.kind === "branch-range",
        )!.baseRef;
        assert.equal(yield* git(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`]), commit);
      }),
    );

    it("parses checkout progress lines from git's stderr", () => {
      assert.deepStrictEqual(parseGitCheckoutProgressLine("Updating files:  78% (2104/2700)"), {
        percent: 78,
        completed: 2104,
        total: 2700,
      });
      assert.deepStrictEqual(
        parseGitCheckoutProgressLine("Updating files: 100% (2700/2700), done."),
        { percent: 100, completed: 2700, total: 2700 },
      );
      assert.strictEqual(parseGitCheckoutProgressLine("Preparing worktree (new branch 'x')"), null);
    });

    // NTFS rejects a newline in a file name, so there is nothing to preserve there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "preserves newline characters in worktree paths when listing refs",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const worktreesRoot = yield* makeTmpDir("git-vcs-driver-worktrees-");
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(worktreesRoot, "linked\nworktree");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* git(cwd, ["worktree", "add", "-b", "feature/newline-path", worktreePath]);

          const refs = yield* driver.listRefs({ cwd, refresh: true });
          const listedPath = refs.refs.find(
            (ref) => ref.name === "feature/newline-path",
          )?.worktreePath;

          if (typeof listedPath !== "string") {
            return assert.fail("expected the linked branch to include its worktree path");
          }
          assert.equal(
            NodeFS.realpathSync.native(listedPath),
            NodeFS.realpathSync.native(worktreePath),
          );
        }),
    );

    it.effect.each([
      ["recursive", false],
      ["recursive", true],
      ["top-level", false],
      ["top-level", true],
    ] as const)("finishes a slow submodule checkout (%s, progress: %s)", ([submodules, progress]) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        yield* writeTextFile(submoduleRepo, ".gitattributes", "* text eol=lf\n");
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# shared\n");
        yield* git(submoduleRepo, ["add", "."]);
        yield* git(submoduleRepo, ["commit", "-m", "shared"]);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        // A file URL transfers a pack like a network remote; a plain path hardlinks silently.
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const recordedHead = yield* git(submoduleRepo, ["rev-parse", "HEAD"]);
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# newer remote default\n");
        yield* git(submoduleRepo, ["commit", "-am", "advance remote default"]);

        const updateStarted = yield* Deferred.make<void>();
        const releaseUpdate = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args[0] === "submodule" &&
              command.args[1] === "update"
            ) {
              yield* Deferred.succeed(updateStarted, undefined);
              yield* Deferred.await(releaseUpdate);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
        const lines = yield* Ref.make<ReadonlyArray<string>>([]);

        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "submodule-worktree",
        );
        const creation = yield* driver
          .createWorktree(
            {
              cwd,
              path: worktreePath,
              refName: initialBranch,
              newRefName: "feature/submodules",
            },
            {
              submodules,
              progress: {
                onSubmodulesFinished: (result) =>
                  Ref.update(finished, (items) => [...items, result]),
                ...(progress
                  ? {
                      onSubmoduleLine: (line: string) =>
                        Ref.update(lines, (items) => [...items, line]),
                    }
                  : {}),
              },
            },
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(updateStarted);
        yield* TestClock.adjust("6 minutes");
        yield* Deferred.succeed(releaseUpdate, undefined);
        yield* Fiber.join(creation);

        assert.deepEqual(yield* Ref.get(finished), [{ ok: true, detail: null }]);
        assert.equal(
          yield* fileSystem.exists(pathService.join(worktreePath, "shared", "SHARED.md")),
          true,
        );
        assert.equal(
          yield* git(pathService.join(worktreePath, "shared"), ["rev-parse", "HEAD"]),
          recordedHead,
        );
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
        assert.equal(
          yield* git(pathService.join(worktreePath, "shared"), ["status", "--porcelain"]),
          "",
        );
        if (progress) {
          assert.isTrue(
            (yield* Ref.get(lines)).some((line) => line.startsWith("Receiving objects")),
          );
        }
      }).pipe(withGitFileProtocol),
    );

    it.effect("sparse worktrees read .gitmodules and onicode.json from HEAD", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# shared\n");
        yield* git(submoduleRepo, ["add", "."]);
        yield* git(submoduleRepo, ["commit", "-m", "shared"]);
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* writeTextFile(cwd, "sparse-patterns.txt", "/shared/\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktrees = yield* makeTmpDir("git-worktrees-");

        const createSparse = Effect.fn(function* (projectFile: string, branch: string) {
          yield* writeTextFile(cwd, "onicode.json", projectFile);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", branch]);
          const sparsePath = pathService.join(worktrees, branch);
          // A relative path also covers the git commands that run inside the new worktree.
          yield* driver.createWorktree({
            cwd,
            path: pathService.relative(cwd, sparsePath),
            refName: initialBranch,
            newRefName: branch,
          });
          assert.isFalse(yield* fileSystem.exists(pathService.join(sparsePath, ".gitmodules")));
          assert.isFalse(yield* fileSystem.exists(pathService.join(sparsePath, "onicode.json")));
          return yield* fileSystem.exists(pathService.join(sparsePath, "shared", "SHARED.md"));
        });

        assert.isTrue(
          yield* createSparse(`{ "worktreeSparsePatternsPath": "sparse-patterns.txt" }`, "sparse"),
        );
        assert.isFalse(
          yield* createSparse(
            `{ "worktreeSparsePatternsPath": "sparse-patterns.txt", "worktreeSubmodules": "none" }`,
            "sparse-none",
          ),
        );
      }).pipe(withGitFileProtocol),
    );

    it.effect("still creates the worktree when submodule checkout fails", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* fileSystem.writeFileString(
          pathService.join(cwd, ".gitmodules"),
          (yield* fileSystem.readFileString(pathService.join(cwd, ".gitmodules"))) +
            '[submodule "missing"]\n\tpath = missing\n\turl = /nonexistent/repo.git\n',
        );
        yield* git(cwd, ["add", "."]);
        const gitlink = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${gitlink},missing`]);
        yield* git(cwd, ["commit", "-m", "add unreachable submodule"]);

        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "broken-submodule-worktree",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
        const created = yield* driver.createWorktree(
          {
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/broken-submodules",
          },
          {
            progress: {
              onSubmodulesFinished: (result) => Ref.update(finished, (items) => [...items, result]),
            },
          },
        );

        assert.equal(created.worktree.path, worktreePath);
        assert.equal(yield* fileSystem.exists(worktreePath), true);
        const results = yield* Ref.get(finished);
        assert.lengthOf(results, 1);
        assert.isFalse(results[0]!.ok);
        assert.include(results[0]!.detail, "GitVcsDriver.createWorktree.updateSubmodules");
        // A submodule that did clone must not be left as a bare gitdir that reads as modified.
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
        // Resuming is best effort too: an unreachable submodule must not fail every later turn.
        yield* driver.updateWorktreeSubmodules(worktreePath);
      }).pipe(withGitFileProtocol),
    );

    it.effect("resumes submodule clones that stopped before checkout, keeping edits", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const inner = yield* makeTmpDir("git-submodule-inner-");
        yield* initRepoWithCommit(inner);
        for (const name of ["lib[1]", "lib1"]) {
          const repo = yield* makeTmpDir("git-submodule-");
          yield* initRepoWithCommit(repo);
          if (name === "lib1") {
            yield* git(repo, ["submodule", "add", NodeURL.pathToFileURL(inner).href, "inner"]);
            yield* git(repo, ["commit", "-m", "add nested submodule"]);
          }
          yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(repo).href, name]);
        }
        // A declared path that is no gitlink, here the repository itself, must not be recursed into.
        yield* git(cwd, ["config", "-f", ".gitmodules", "submodule.self.path", "."]);
        yield* git(cwd, ["config", "-f", ".gitmodules", "submodule.self.url", "./"]);
        yield* git(cwd, ["add", ".gitmodules"]);
        yield* git(cwd, ["commit", "-m", "add submodules"]);
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "resume");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/resume-submodules",
        });
        // What a clone stopped before checkout leaves: HEAD at the gitlink, no index, no files.
        const stopBeforeCheckout = (submoduleDir: string) =>
          Effect.gen(function* () {
            const index = yield* git(submoduleDir, ["rev-parse", "--git-path", "index"]);
            yield* fileSystem.remove(pathService.resolve(submoduleDir, index));
            yield* fileSystem.remove(pathService.join(submoduleDir, "README.md"));
          });
        const stopped = pathService.join(worktreePath, "lib[1]");
        const nested = pathService.join(worktreePath, "lib1", "inner");
        yield* stopBeforeCheckout(stopped);
        yield* stopBeforeCheckout(nested);
        // A configured merge would leave the existing clone as it is.
        yield* git(worktreePath, ["config", "submodule.lib[1].update", "merge"]);
        const edit = pathService.join(worktreePath, "lib1", "README.md");
        yield* fileSystem.writeFileString(edit, "local edit\n");

        yield* driver.updateWorktreeSubmodules(worktreePath);

        assert.equal(yield* fileSystem.exists(pathService.join(stopped, "README.md")), true);
        assert.equal(yield* fileSystem.exists(pathService.join(nested, "README.md")), true);
        assert.equal(yield* fileSystem.readFileString(edit), "local edit\n");
      }).pipe(withGitFileProtocol),
    );

    it.effect("creates worktrees under the configured worktrees directory", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* makeTmpDir("custom-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory },
        );
        assert.equal(
          pathService.dirname(created.worktree.path),
          pathService.join(worktreesDirectory, pathService.basename(cwd)),
        );
        assert.match(
          pathService.basename(created.worktree.path),
          /^feature-custom-dir-[0-9a-f]{16}$/,
        );
        assert.equal(yield* fileSystem.exists(created.worktree.path), true);

        yield* git(cwd, ["worktree", "remove", "--force", created.worktree.path]);
        yield* git(cwd, ["branch", "-D", "feature/custom-dir"]);
        yield* fileSystem.makeDirectory(created.worktree.path);
        const leftover = pathService.join(created.worktree.path, "notes.txt");
        yield* fileSystem.writeFileString(leftover, "my notes");
        const recreated = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory },
        );
        assert.notEqual(recreated.worktree.path, created.worktree.path);
        assert.equal(
          yield* git(recreated.worktree.path, ["branch", "--show-current"]),
          "feature/custom-dir",
        );
        assert.deepEqual(yield* fileSystem.readDirectory(created.worktree.path), ["notes.txt"]);

        const error = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/relative-dir" },
            { worktreesDirectory: "relative/worktrees" },
          )
          .pipe(Effect.flip);
        assert.match(error.detail, /must be an absolute folder on this machine/);

        const rootError = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/root-dir" },
            { worktreesDirectory: "/" },
          )
          .pipe(Effect.flip);
        assert.match(rootError.detail, /not a drive root/);
      }),
    );

    it.effect(
      "keeps generated paths distinct across branch spellings and equal repository basenames",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTmpDir();
          const worktreesDirectory = yield* makeTmpDir();
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const paths = new Set<string>();
          for (const owner of ["one", "two"]) {
            const cwd = path.join(root, owner, "repository");
            yield* fs.makeDirectory(cwd, { recursive: true });
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            for (const branch of ["feat/a", "feat-a"]) {
              const created = yield* driver.createWorktree(
                { cwd, path: null, refName: initialBranch, newRefName: branch },
                { worktreesDirectory },
              );
              paths.add(created.worktree.path);
              assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
            }
          }
          assert.equal(paths.size, 4);
        }),
    );

    it.effect("keeps generated worktree folders short without changing long branch names", () =>
      Effect.gen(function* () {
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = NodeFS.realpathSync.native(
          yield* makeTmpDir("custom-worktrees-"),
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const folders = new Set<string>();
        const branches = [
          `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"c".repeat(90)}`,
          `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"d".repeat(90)}`,
          `feature/${"a".repeat(40)}/5fac`,
          `feature/${"a".repeat(40)}/18828`,
          `${"a".repeat(22)}😀/${"b".repeat(30)}`,
          "😀".repeat(60),
          "界".repeat(80),
          "z".repeat(40),
          "z".repeat(41),
        ];
        for (const branch of branches) {
          const created = yield* driver.createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: branch },
            { worktreesDirectory },
          );
          const folder = pathService.basename(created.worktree.path);
          assert.isAtMost(Buffer.byteLength(folder), 40);
          assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
          assert.include(
            yield* git(cwd, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"]),
            `worktree ${porcelainPath(created.worktree.path)}`,
          );
          folders.add(folder);
        }
        assert.equal(folders.size, branches.length);
      }),
    );

    it.effect("resolves the submodule mode from the option, then onicode.json", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const nestedRepo = yield* makeTmpDir("git-nested-");
        yield* initRepoWithCommit(nestedRepo);
        yield* writeTextFile(nestedRepo, "NESTED.md", "# nested\n");
        yield* git(nestedRepo, ["add", "."]);
        yield* git(nestedRepo, ["commit", "-m", "nested"]);
        const innerRepo = yield* makeTmpDir("git-inner-");
        yield* initRepoWithCommit(innerRepo);
        yield* writeTextFile(innerRepo, "INNER.md", "# inner\n");
        yield* git(innerRepo, ["submodule", "add", nestedRepo, "nested"]);
        yield* git(innerRepo, ["add", "."]);
        yield* git(innerRepo, ["commit", "-m", "inner"]);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", innerRepo, "inner"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreesDir = yield* makeTmpDir("git-worktrees-");

        const createWithMode = Effect.fn(function* (
          fileMode: WorktreeSubmodules,
          branch: string,
          submodules: WorktreeSubmodules | null = null,
        ) {
          yield* writeTextFile(cwd, "onicode.json", `{ "worktreeSubmodules": "${fileMode}" }`);
          yield* git(cwd, ["add", "onicode.json"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", `submodules: ${fileMode}`]);
          const worktreePath = pathService.join(worktreesDir, branch);
          const disabled = yield* Ref.make<"settings" | "onicode.json" | false>(false);
          yield* driver.createWorktree(
            { cwd, path: worktreePath, refName: initialBranch, newRefName: branch },
            {
              submodules,
              progress: { onSubmodulesDisabled: ({ source }) => Ref.set(disabled, source) },
            },
          );
          return {
            disabled: yield* Ref.get(disabled),
            inner: yield* fileSystem.exists(pathService.join(worktreePath, "inner", "INNER.md")),
            nested: yield* fileSystem.exists(
              pathService.join(worktreePath, "inner", "nested", "NESTED.md"),
            ),
          };
        });

        assert.deepEqual(yield* createWithMode("recursive", "recursive"), {
          disabled: false,
          inner: true,
          nested: true,
        });
        assert.deepEqual(yield* createWithMode("top-level", "top-level"), {
          disabled: false,
          inner: true,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("recursive", "setting-none", "none"), {
          disabled: "settings",
          inner: false,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("none", "setting-wins", "top-level"), {
          disabled: false,
          inner: true,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("none", "none"), {
          disabled: "onicode.json",
          inner: false,
          nested: false,
        });
      }).pipe(withGitFileProtocol),
    );

    it.effect("checks out only the onicode.json sparse patterns in a new worktree", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const repo = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(repo);
        yield* writeTextFile(repo, "src/app.ts", "export {};\n");
        yield* writeTextFile(repo, "assets/large.bin", "large\n");
        yield* writeTextFile(repo, "sparse-patterns.txt", "/*\n!/assets/\n");
        yield* writeTextFile(
          repo,
          "onicode.json",
          `{ "worktreeSparsePatternsPath": "./sparse-patterns.txt" }`,
        );
        yield* git(repo, ["add", "."]);
        yield* git(repo, ["commit", "-m", "sparse patterns"]);
        yield* git(repo, ["checkout", "-q", "-b", "previous"]);
        yield* git(repo, ["checkout", "-q", initialBranch]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        // A project opened at a subdirectory still reads both files from the repository root.
        const cwd = pathService.join(repo, "src");

        const assertSparse = Effect.fn(function* (worktreePath: string, branch: string) {
          assert.isTrue(yield* fileSystem.exists(pathService.join(worktreePath, "src", "app.ts")));
          assert.isFalse(
            yield* fileSystem.exists(pathService.join(worktreePath, "assets", "large.bin")),
          );
          assert.equal(yield* git(worktreePath, ["sparse-checkout", "list"]), "/*\n!/assets/");
          assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), branch);
        });

        const sparse = pathService.join(worktrees, "sparse");
        yield* driver.createWorktree({
          cwd,
          path: pathService.relative(cwd, sparse),
          refName: initialBranch,
          newRefName: "feature/sparse",
        });
        yield* assertSparse(sparse, "feature/sparse");

        const fromPrevious = pathService.join(worktrees, "from-previous");
        yield* driver.createWorktree({
          cwd,
          path: fromPrevious,
          refName: "-",
          newRefName: "feature/from-previous",
        });
        yield* assertSparse(fromPrevious, "feature/from-previous");
        assert.notInclude(yield* git(repo, ["worktree", "list", "--porcelain"]), "locked");

        // Only the sparse checkout runs the hook, so its failure removes the locked registration.
        yield* writeTextFile(repo, ".git/hooks/post-checkout", "#!/bin/sh\nexit 1\n");
        yield* fileSystem.chmod(pathService.join(repo, ".git/hooks/post-checkout"), 0o755);
        const failed = pathService.join(worktrees, "failed");
        yield* Effect.flip(
          driver.createWorktree({
            cwd,
            path: failed,
            refName: initialBranch,
            newRefName: "feature/failed",
          }),
        );
        assert.isFalse(yield* fileSystem.exists(failed));
        assert.notInclude(yield* git(repo, ["worktree", "list", "--porcelain"]), "feature/failed");
        assert.equal(yield* git(repo, ["branch", "--list", "feature/failed"]), "");
      }),
    );

    it.effect(
      "fails without a worktree when the onicode.json sparse pattern path is not a file",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "patterns/keep.txt", "/*\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const worktrees = yield* makeTmpDir("git-worktrees-");
          for (const patternsPath of ["missing.txt", "patterns"]) {
            yield* writeTextFile(
              cwd,
              "onicode.json",
              JSON.stringify({ worktreeSparsePatternsPath: patternsPath }),
            );
            yield* git(cwd, ["add", "."]);
            yield* git(cwd, ["commit", "-m", "missing sparse patterns"]);
            const worktreePath = pathService.join(worktrees, patternsPath);

            const error = yield* Effect.flip(
              driver.createWorktree({
                cwd,
                path: worktreePath,
                refName: initialBranch,
                newRefName: `feature/${patternsPath}`,
              }),
            );

            assert.include(error.detail, patternsPath);
            assert.isFalse(yield* fileSystem.exists(worktreePath));
            assert.notInclude(yield* git(cwd, ["worktree", "list"]), worktreePath);
            assert.equal(yield* git(cwd, ["branch", "--list", `feature/${patternsPath}`]), "");
          }
        }),
    );

    it.effect("still creates the worktree when the base-ref config stays locked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "locked-config");
        yield* writeTextFile(cwd, ".git/config.lock", "");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        // The base-ref write retries on the real clock before giving up.
        const created = yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/locked-config",
            baseRefName: initialBranch,
          }),
        );

        assert.deepEqual(created.worktree, {
          path: worktreePath,
          refName: "feature/locked-config",
        });
        assert.equal(
          yield* git(worktreePath, ["branch", "--show-current"]),
          "feature/locked-config",
        );
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(worktreePath, "README.md")),
          "# test\n",
        );
        assert.equal(
          yield* driver.readConfigValue(
            worktreePath,
            "branch.feature/locked-config.oni-merge-base",
          ),
          null,
        );
        assert.equal(yield* fileSystem.exists(pathService.join(cwd, ".git/config.lock")), true);
      }),
    );

    it.effect("reports a rename as done when Git moved the ref but kept the config locked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "onicode/abcd1234"]);
        yield* writeTextFile(cwd, ".git/config.lock", "");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const renamed = yield* TestClock.withLive(
          driver.renameBranch({
            cwd,
            oldBranch: "onicode/abcd1234",
            newBranch: "onicode/fix-login",
          }),
        );

        assert.equal(renamed.branch, "onicode/fix-login");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "onicode/fix-login");
      }),
    );

    it.effect.each([false, true])(
      "cleans up links left by successful worktree removal, preserving ordinary files: %s",
      (keepFile) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const outside = yield* makeTmpDir("git-worktree-link-target-");
          yield* writeTextFile(outside, "keep.txt", "external target\n");
          const worktreePath = pathService.join(cwd, "leftover");
          const nested = pathService.join(worktreePath, "node_modules");
          yield* fileSystem.makeDirectory(nested, { recursive: true });
          yield* fileSystem.makeDirectory(pathService.join(worktreePath, "empty"));
          NodeFS.symlinkSync(outside, pathService.join(worktreePath, "linked"), "junction");
          NodeFS.symlinkSync(outside, pathService.join(nested, "pkg"), "junction");
          if (keepFile) {
            yield* writeTextFile(worktreePath, "notes/draft.txt", "new work\n");
          }

          // Git removes symlinks on Unix; simulate its successful Windows removal
          // leaving junctions behind so the cleanup is exercised on every platform.
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args.join(" ").includes("worktree remove")
              ? Effect.succeed(makeSuccessfulHandle(""))
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          yield* driver.removeWorktree({ cwd, path: worktreePath });

          assert.equal(
            yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
            "external target\n",
          );
          if (keepFile) {
            assert.deepEqual(yield* fileSystem.readDirectory(worktreePath), ["notes"]);
            assert.equal(
              yield* fileSystem.readFileString(pathService.join(worktreePath, "notes/draft.txt")),
              "new work\n",
            );
          } else {
            assert.equal(yield* fileSystem.exists(worktreePath), false);
          }
        }),
    );

    it.effect("keeps a worktree whose untracked files status is configured to hide", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "hidden");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/hidden",
        });
        yield* git(cwd, ["config", "status.showUntrackedFiles", "no"]);
        yield* writeTextFile(worktreePath, "notes.txt", "draft\n");
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");

        const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

        assert.isTrue(Result.isFailure(result));
        const fileSystem = yield* FileSystem.FileSystem;
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(worktreePath, "notes.txt")),
          "draft\n",
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "removes a worktree whose .git file git-annex replaced with a symlink, keeping the symlink when refused",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "annexed");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/annexed",
          });
          const gitFile = pathService.join(worktreePath, ".git");
          const adminDir = (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).trim();
          NodeFS.rmSync(gitFile);
          NodeFS.symlinkSync(adminDir, gitFile);
          yield* writeTextFile(worktreePath, "notes.txt", "draft\n");

          const refused = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

          assert.isTrue(Result.isFailure(refused));
          assert.isTrue(NodeFS.lstatSync(gitFile).isSymbolicLink());
          assert.equal(NodeFS.realpathSync(gitFile), NodeFS.realpathSync(adminDir));
          NodeFS.rmSync(pathService.join(worktreePath, "notes.txt"));

          yield* driver.removeWorktree({ cwd, path: worktreePath });

          assert.isFalse(NodeFS.existsSync(worktreePath));
          assert.isFalse(NodeFS.existsSync(adminDir));
        }),
    );

    it.effect("leaves a folder alone that only shares the worktree's short name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "short");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/short",
        });
        // Unrelated to the worktree, but resolving "short" against cwd lands here.
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        const unrelated = pathService.join(cwd, "short");
        NodeFS.mkdirSync(unrelated);
        NodeFS.symlinkSync(outside, pathService.join(unrelated, "linked"), "junction");

        yield* Effect.result(driver.removeWorktree({ cwd, path: "short" }));

        assert.isTrue(NodeFS.lstatSync(pathService.join(unrelated, "linked")).isSymbolicLink());
        assert.equal(yield* fileSystem.exists(worktreePath), true);
      }),
    );

    // A read-only folder stops the delete partway, as a dev server writing into it does.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
      "loses nothing in a worktree whose folder cannot be fully deleted",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, ".gitignore", ".env.local\nnode_modules/\nbuild/\n");
          yield* git(cwd, ["add", ".gitignore"]);
          yield* git(cwd, ["commit", "-m", "ignore local data"]);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "busy");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/busy",
          });
          yield* writeTextFile(worktreePath, ".env.local", "SECRET=1\n");
          yield* writeTextFile(worktreePath, "node_modules/pkg/index.js", "x\n");
          // Many siblings, so some are listed before the blocked folder whatever the order.
          for (let index = 0; index < 32; index++)
            yield* writeTextFile(worktreePath, `node_modules/pkg${index}/index.js`, "x\n");
          const blocked = pathService.join(worktreePath, "build");
          yield* writeTextFile(worktreePath, "build/out.txt", "output\n");
          NodeFS.chmodSync(blocked, 0o555);
          const before = NodeFS.readdirSync(worktreePath).toSorted();
          const nodeModulesBefore = NodeFS.readdirSync(
            pathService.join(worktreePath, "node_modules"),
          ).toSorted();

          // Storage cleanup's default: ignored files do not count as local changes.
          const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));
          NodeFS.chmodSync(blocked, 0o755);

          assert.isTrue(Result.isFailure(result));
          assert.deepEqual(NodeFS.readdirSync(worktreePath).toSorted(), before);
          assert.deepEqual(
            NodeFS.readdirSync(pathService.join(worktreePath, "node_modules")).toSorted(),
            nodeModulesBefore,
          );
          assert.equal(
            NodeFS.readFileSync(pathService.join(worktreePath, ".env.local"), "utf8"),
            "SECRET=1\n",
          );
          assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
        }),
    );

    it.effect.each([
      ["native", ""],
      ["Windows with trailing NBSP in metadata paths", "\u00a0"],
    ] as const)("force-removes a worktree without deleting junction targets: %s", ([, suffix]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
        yield* git(cwd, ["add", ".gitignore"]);
        yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const commonDir = pathService.join(cwd, suffix ? "metadata" + suffix : ".git");
        if (suffix) yield* git(cwd, ["init", "--separate-git-dir", commonDir]);
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        yield* writeTextFile(outside, "keep.txt", "keep\n");
        const worktreeName = "linked" + suffix;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), worktreeName);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/linked",
        });
        // Junctions on Windows, the way pnpm links packages; symlinks elsewhere.
        NodeFS.mkdirSync(pathService.join(worktreePath, "node_modules"));
        NodeFS.symlinkSync(
          outside,
          pathService.join(worktreePath, "node_modules", "dep"),
          "junction",
        );
        NodeFS.symlinkSync(outside, pathService.join(worktreePath, "shared"), "junction");

        const platform = yield* HostProcess.Platform;
        yield* driver
          .removeWorktree({ cwd, path: worktreePath, force: true })
          .pipe(Effect.provideService(HostProcess.Platform, suffix ? "win32" : platform));

        assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), []);
        assert.isFalse(
          yield* fileSystem.exists(pathService.join(commonDir, "worktrees", worktreeName)),
        );
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
          "keep\n",
        );
      }),
    );

    it.effect("keeps the junctions of a worktree that git refuses to remove", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
        yield* git(cwd, ["add", ".gitignore"]);
        yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
        const pathService = yield* Path.Path;
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "linked");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/linked",
        });
        const link = pathService.join(worktreePath, "node_modules");
        NodeFS.symlinkSync(outside, link, "junction");
        yield* writeTextFile(worktreePath, "notes.txt", "draft\n");

        const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

        assert.isTrue(Result.isFailure(result));
        assert.isTrue(NodeFS.lstatSync(link).isSymbolicLink());
        assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), ["linked"]);
      }),
    );

    // A read-only folder stops the delete partway, as a process still writing into it does.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
      "keeps a worktree Git can remove again when its folder cannot be fully deleted",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "stuck");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/stuck",
          });
          const locked = pathService.join(worktreePath, "build");
          yield* writeTextFile(worktreePath, "build/out.txt", "output\n");
          NodeFS.chmodSync(locked, 0o555);

          const result = yield* Effect.result(
            driver.removeWorktree({ cwd, path: worktreePath, force: true }),
          );
          NodeFS.chmodSync(locked, 0o755);

          assert.isTrue(Result.isFailure(result));
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), worktreePath);
          yield* git(worktreePath, ["rev-parse", "--git-dir"]);
          yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });
          assert.isFalse(NodeFS.existsSync(worktreePath));
        }),
    );

    it.effect("removes a worktree when a build deletes one of its entries during the delete", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "racing");
        yield* (yield* GitVcsDriver.GitVcsDriver).createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/racing",
        });
        yield* writeTextFile(worktreePath, "build/out.txt", "output\n");
        const fileSystem = yield* FileSystem.FileSystem;
        // The folder is listed, then the build cleans `build` before the delete reaches it.
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            readDirectory: (target, options) =>
              fileSystem
                .readDirectory(target, options)
                .pipe(
                  Effect.tap((names) =>
                    names.includes("build")
                      ? fileSystem.remove(pathService.join(target, "build"), { recursive: true })
                      : Effect.void,
                  ),
                ),
          }),
        );

        yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });

        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.notInclude(
          yield* git(cwd, ["worktree", "list", "--porcelain"]),
          porcelainPath(worktreePath),
        );
      }),
    );

    it.effect("removes a worktree when called from inside it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "self");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/self",
        });

        yield* driver.removeWorktree({ cwd: worktreePath, path: worktreePath, force: true });

        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.notInclude(
          yield* git(cwd, ["worktree", "list", "--porcelain"]),
          porcelainPath(worktreePath),
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)("removes a worktree given through a symlink to it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const root = yield* makeTmpDir("git-worktrees-");
        const worktreePath = pathService.join(root, "actual");
        const alias = pathService.join(root, "alias");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/aliased",
        });
        NodeFS.symlinkSync(worktreePath, alias, "junction");

        yield* driver.removeWorktree({ cwd, path: alias, force: true });

        assert.isFalse(NodeFS.existsSync(worktreePath));
        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "actual");
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a hard-linked copy of a worktree that Git does not list",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const root = yield* makeTmpDir("git-worktrees-");
          const worktreePath = pathService.join(root, "original");
          const copy = pathService.join(root, "copy");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/copied",
          });
          NodeFS.mkdirSync(copy);
          for (const name of NodeFS.readdirSync(worktreePath))
            NodeFS.linkSync(pathService.join(worktreePath, name), pathService.join(copy, name));

          const result = yield* Effect.result(
            driver.removeWorktree({ cwd, path: copy, force: true }),
          );

          assert.isTrue(Result.isFailure(result));
          assert.isTrue(NodeFS.existsSync(pathService.join(copy, ".git")));
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), "original");
        }),
    );

    it.effect("refuses to remove a worktree through a repository that does not own it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const otherRepo = yield* makeTmpDir();
        yield* initRepoWithCommit(otherRepo);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "owned");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/owned",
        });

        const result = yield* Effect.result(
          driver.removeWorktree({ cwd: otherRepo, path: worktreePath, force: true }),
        );

        assert.isTrue(Result.isFailure(result));
        assert.isTrue(NodeFS.existsSync(pathService.join(worktreePath, ".git")));
        assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), worktreePath);
      }),
    );

    it.effect("prunes stale registrations when removing an already-gone worktree", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreesRoot = yield* makeTmpDir("git-worktrees-");
        const stalePath = pathService.join(worktreesRoot, "stale");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createWorktree({
          cwd,
          path: stalePath,
          refName: initialBranch,
          newRefName: "feature/stale",
        });
        yield* fileSystem.remove(stalePath, { recursive: true });

        yield* driver.removeWorktree({
          cwd,
          path: pathService.join(worktreesRoot, "never-registered"),
        });

        const registered = yield* git(cwd, ["worktree", "list", "--porcelain"]);
        assert.notInclude(registered, "stale");
      }),
    );

    it.effect(
      "times out and terminates a stalled worktree-contents worker while keeping the worktree removable",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "stalled");
          const realDriver = yield* GitVcsDriver.GitVcsDriver;
          yield* realDriver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/stalled",
          });
          const realWorktreePath = yield* fileSystem.realPath(worktreePath);

          const started = yield* Deferred.make<void>();
          let spawnForceKillAfter: unknown;
          const killCalls: Array<unknown> = [];
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) => {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("__remove-worktree-contents")
            ) {
              spawnForceKillAfter = command.options.forceKillAfter;
              const handle = ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(4242),
                exitCode: Effect.never,
                exitStatus: Effect.never,
                isRunning: Effect.succeed(true),
                kill: (options) =>
                  Effect.sync(() => {
                    killCalls.push(options?.forceKillAfter);
                  }),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.concat(
                  Stream.encodeText(Stream.make("still deleting...\n")),
                  Stream.never,
                ),
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
              return Effect.acquireRelease(Effect.succeed(handle), (child) =>
                child
                  .kill(
                    command.options.forceKillAfter === undefined
                      ? undefined
                      : { forceKillAfter: command.options.forceKillAfter },
                  )
                  .pipe(Effect.ignore),
              ).pipe(Effect.tap(() => Deferred.succeed(started, undefined)));
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const fiber = yield* Effect.forkChild(
            Effect.result(driver.removeWorktree({ cwd, path: worktreePath, force: true })),
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust(Duration.millis(WORKTREE_REMOVE_TIMEOUT_MS));
          const result = yield* Fiber.join(fiber);

          if (!Result.isFailure(result)) {
            assert.fail("expected stalled worktree removal to time out");
          }
          assert.equal(result.failure._tag, "GitCommandError");
          assert.equal(result.failure.detail, `fatal: failed to delete '${realWorktreePath}'`);
          assert.equal(result.failure.cause, `timed out after ${WORKTREE_REMOVE_TIMEOUT_MS}ms`);
          assert.equal(spawnForceKillAfter, "30 seconds");
          assert.deepEqual(killCalls, ["30 seconds"]);
          assert.isTrue(NodeFS.existsSync(pathService.join(worktreePath, ".git")));
          assert.include(
            yield* git(cwd, ["worktree", "list", "--porcelain"]),
            porcelainPath(worktreePath),
          );

          yield* realDriver.removeWorktree({ cwd, path: worktreePath, force: true });
          assert.isFalse(NodeFS.existsSync(worktreePath));
        }),
    );

    it.effect("terminates a stalled worktree-contents worker when removal is interrupted", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "interrupted");
        const realDriver = yield* GitVcsDriver.GitVcsDriver;
        yield* realDriver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/interrupted",
        });

        const started = yield* Deferred.make<void>();
        const killCalls: Array<unknown> = [];
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("__remove-worktree-contents")
          ) {
            const handle = ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(4243),
              exitCode: Effect.never,
              exitStatus: Effect.never,
              isRunning: Effect.succeed(true),
              kill: (options) =>
                Effect.sync(() => {
                  killCalls.push(options?.forceKillAfter);
                }),
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.never,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
            return Effect.acquireRelease(Effect.succeed(handle), (child) =>
              child
                .kill(
                  command.options.forceKillAfter === undefined
                    ? undefined
                    : { forceKillAfter: command.options.forceKillAfter },
                )
                .pipe(Effect.ignore),
            ).pipe(Effect.tap(() => Deferred.succeed(started, undefined)));
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        const fiber = yield* Effect.forkChild(
          driver.removeWorktree({ cwd, path: worktreePath, force: true }),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);

        assert.deepEqual(killCalls, ["30 seconds"]);
        assert.isTrue(NodeFS.existsSync(pathService.join(worktreePath, ".git")));
        assert.include(
          yield* git(cwd, ["worktree", "list", "--porcelain"]),
          porcelainPath(worktreePath),
        );
      }),
    );

    it.effect(
      "drains oversized worktree-contents stderr while keeping a bounded trimmed rolling tail",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "noisy");
          const realDriver = yield* GitVcsDriver.GitVcsDriver;
          yield* realDriver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/noisy",
          });
          const realWorktreePath = yield* fileSystem.realPath(worktreePath);

          // 500 x 1.2 MB exceeds V8's max string length (~512 MiB), proving streaming does not buffer all stderr.
          const noiseChunkCount = 500;
          const noiseChunk = new Uint8Array(1_200_000).fill("a".charCodeAt(0));
          const tailPrefix = "b".repeat(1977);
          const interiorWhitespace = "  \n";
          const tailSuffix = "FINAL_ERROR_TAIL";
          const tailBody = tailPrefix + interiorWhitespace + tailSuffix;
          const expectedTail = ("a".repeat(2000 - 1 - tailBody.length) + "é" + tailBody).slice(
            -2000,
          );
          const drained = yield* Deferred.make<void>();
          let chunksPulled = 0;
          const stderrStream = Stream.concat(
            Stream.make(new TextEncoder().encode("  \n\t")),
            Stream.concat(
              Stream.range(1, noiseChunkCount, 1).pipe(Stream.map(() => noiseChunk)),
              Stream.make(
                new Uint8Array([0xc3]),
                new Uint8Array([0xa9]),
                new TextEncoder().encode(tailPrefix),
                new TextEncoder().encode(interiorWhitespace),
                new TextEncoder().encode(tailSuffix),
                new TextEncoder().encode(" \n".repeat(1500)),
              ),
            ),
          ).pipe(
            Stream.tap(() =>
              Effect.sync(() => {
                chunksPulled += 1;
              }),
            ),
            Stream.ensuring(Deferred.succeed(drained, undefined).pipe(Effect.ignore)),
          );
          const expectedTotalChunks = 1 + noiseChunkCount + 6;

          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) => {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("__remove-worktree-contents")
            ) {
              const exitCode = Deferred.await(drained).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(1)),
              );
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(4244),
                  exitCode,
                  exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.empty,
                  stderr: stderrStream,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const result = yield* Effect.result(
            driver.removeWorktree({ cwd, path: worktreePath, force: true }),
          );

          assert.equal(chunksPulled, expectedTotalChunks);
          if (!Result.isFailure(result)) {
            assert.fail("expected noisy worktree removal failure");
          }
          assert.equal(result.failure._tag, "GitCommandError");
          assert.equal(result.failure.detail, `fatal: failed to delete '${realWorktreePath}'`);
          assert.equal(result.failure.cause, expectedTail);
          assert.isTrue(NodeFS.existsSync(pathService.join(worktreePath, ".git")));
          assert.include(
            yield* git(cwd, ["worktree", "list", "--porcelain"]),
            porcelainPath(worktreePath),
          );
        }),
    );

    it.effect("removes a worktree when git worktree remove emits over 1 MB of output", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "noisy-remove");
        const realDriver = yield* GitVcsDriver.GitVcsDriver;
        yield* realDriver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/noisy-remove",
        });

        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) &&
          command.args.includes("worktree") &&
          command.args.includes("remove")
            ? Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  ...makeSuccessfulHandle("x".repeat(1_100_000)),
                  stderr: Stream.encodeText(Stream.make("y".repeat(1_100_000))),
                }),
              )
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        yield* driver.removeWorktree({ cwd, path: worktreePath, force: true });
        assert.isFalse(NodeFS.existsSync(worktreePath));
      }),
    );

    it.effect(
      "refuses a dirty non-forced worktree cleanly when git status exceeds output cap",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "huge-status");
          const realDriver = yield* GitVcsDriver.GitVcsDriver;
          yield* realDriver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/huge-status",
          });

          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const megabyteChunk = new TextEncoder().encode("?? a\n".repeat(210_000));
          const spawner = ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("status") &&
            command.args.includes("--porcelain")
              ? Effect.succeed(
                  ChildProcessSpawner.makeHandle({
                    ...makeSuccessfulHandle(""),
                    stdout: Stream.fromIterable(Array.from({ length: 66 }, () => megabyteChunk)),
                  }),
                )
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) {
            assert.include(result.failure.detail, "contains modified or untracked files");
          }
          assert.isTrue(NodeFS.existsSync(worktreePath));
        }),
    );
  });
});
