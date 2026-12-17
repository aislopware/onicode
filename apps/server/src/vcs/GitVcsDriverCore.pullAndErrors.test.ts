// oxlint-disable effecttsgo/node-builtin-import -- realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@onicode/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import { afterAll, vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner, CommandLine } from "effect/process";
import { symlinksSupported } from "@onicode/shared/testing/symlinks";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";
import {
  encodeGitCommandError,
  layerServerConfig,
  layerTest,
  makeNonRepositoryHandle,
  makeSuccessfulHandle,
  makeFailedHandle,
  makeTmpDir,
  writeTextFile,
  git,
  gitAtLeast,
  gitHasReftable,
  initRepoWithCommit,
  commitInitialRepo,
  cleanupRepoTemplate,
} from "./GitVcsDriverCore.testkit.ts";

afterAll(cleanupRepoTemplate);

// Only the keys: a failed assertion must not print the rest of the environment.
const gitConfigKeys = (env: Record<string, unknown> | undefined) =>
  Object.entries({ ...env })
    .filter(([name]) => name.startsWith("GIT_CONFIG_KEY_"))
    .map(([, value]) => String(value))
    .join("\n");

it.effect.each(["root", "nested", "worktree"] as const)(
  "skips clean filters while the %s index is locked and resumes after unlock",
  (location) =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* makeTmpDir();
      yield* initRepoWithCommit(repository);
      const cwd = location === "worktree" ? yield* makeTmpDir() : repository;
      if (location === "worktree") {
        yield* git(repository, ["worktree", "add", "--detach", cwd]);
      }
      yield* git(cwd, ["config", "filter.probe.clean", "echo clean >> .filter-runs; cat"]);
      yield* writeTextFile(cwd, ".gitattributes", "asset.bin filter=probe\n");
      yield* writeTextFile(cwd, ".gitignore", ".filter-runs\n");
      yield* writeTextFile(cwd, "asset.bin", "original\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "filtered asset"]);
      NodeFS.utimesSync(path.join(cwd, "asset.bin"), 1, 1);
      const runsPath = path.join(cwd, ".filter-runs");
      yield* fs.remove(runsPath, { force: true });
      const indexPath = yield* git(cwd, ["rev-parse", "--git-path", "index"]);
      const lockPath = `${path.resolve(cwd, indexPath)}.lock`;
      yield* fs.writeFileString(lockPath, "");
      const statusCwd = location === "nested" ? path.join(cwd, "nested") : cwd;
      yield* fs.makeDirectory(statusCwd, { recursive: true });

      for (let poll = 0; poll < 3; poll++) {
        const result = yield* driver.statusDetailsLocal(statusCwd).pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) assert.include(result.failure.detail, "index is locked");
      }
      assert.isFalse(yield* fs.exists(runsPath));
      assert.isTrue(yield* fs.exists(lockPath));

      yield* fs.remove(lockPath);
      const status = yield* driver.statusDetailsLocal(statusCwd);
      assert.isFalse(status.hasWorkingTreeChanges);
      assert.include(yield* fs.readFileString(runsPath), "clean");
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["origin", "github"] as const)(
  "recognizes %s as the primary remote after a driver mutation",
  (remoteName) =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);

      assert.equal((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote, false);
      assert.equal((yield* driver.listRefs({ cwd })).hasPrimaryRemote, false);

      yield* driver.ensureRemote({ cwd, preferredName: remoteName, url: remote });

      assert.equal((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote, true);
      assert.equal((yield* driver.listRefs({ cwd })).hasPrimaryRemote, true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { hookExitCode: 0, commonDirFailure: "none" },
  { hookExitCode: 1, commonDirFailure: "none" },
  { hookExitCode: 0, commonDirFailure: "error" },
  { hookExitCode: 1, commonDirFailure: "error" },
  { hookExitCode: 0, commonDirFailure: "non-repository" },
  { hookExitCode: 1, commonDirFailure: "non-repository" },
])(
  "invalidates sibling worktree refs and status after checkout hook exit $hookExitCode with common-dir failure $commonDirFailure",
  ({ hookExitCode, commonDirFailure }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        let invalidationFailure = "none";
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) {
              return yield* Effect.die("expected a standard Git command");
            }
            spawnedArgs.push(command.args.map(String));
            if (invalidationFailure !== "none" && command.args.includes("--git-common-dir")) {
              if (invalidationFailure === "non-repository") return makeNonRepositoryHandle();
              return ChildProcessSpawner.makeHandle({
                ...makeNonRepositoryHandle(),
                stderr: Stream.encodeText(Stream.make("fatal: could not read repository metadata")),
              });
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const siblingPath = path.join(yield* makeTmpDir("git-worktrees-"), "sibling");
        yield* git(cwd, ["worktree", "add", "-b", "cache-sibling", siblingPath, "HEAD"]);

        const before = yield* driver.listRefs({ cwd: siblingPath, refresh: true });
        assert.isTrue(before.refs.find((ref) => ref.name === "cache-sibling")?.current);
        const statusBefore = yield* driver.statusDetailsLocal(siblingPath);
        assert.isFalse(statusBefore.hasOriginRemote);
        assert.isFalse(statusBefore.isDefaultBranch);
        yield* driver.listRefs({ cwd, refresh: true });
        yield* git(cwd, ["checkout", "-b", "creator-current"]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\n" +
            "git remote add origin https://example.invalid/repo.git || exit 2\n" +
            "git update-ref refs/remotes/origin/cache-sibling HEAD || exit 2\n" +
            "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/cache-sibling || exit 2\n" +
            `exit ${hookExitCode}\n`,
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "created");
        spawnedArgs.length = 0;
        invalidationFailure = commonDirFailure;

        const created = yield* driver
          .createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/cache-created",
          })
          .pipe(Effect.result);

        assert.equal(Result.isSuccess(created), hookExitCode === 0);
        if (Result.isFailure(created)) {
          assert.equal(created.failure.operation, "GitVcsDriver.createWorktree");
          assert.equal(created.failure.detail, "git worktree add failed");
          assert.equal(created.failure.exitCode, hookExitCode);
        }
        const metadataQueries = spawnedArgs.filter((args) => args.includes("--git-common-dir"));
        assert.deepStrictEqual(
          metadataQueries,
          Array.from({ length: commonDirFailure === "none" ? 1 : 3 }, () => [
            "rev-parse",
            "--git-common-dir",
          ]),
        );
        assert.isFalse(spawnedArgs.some((args) => args.includes("symbolic-ref")));
        invalidationFailure = "none";

        spawnedArgs.length = 0;
        const creatorStatus = yield* driver.statusDetailsLocal(cwd);
        assert.equal(creatorStatus.branch, "creator-current");
        assert.isTrue(spawnedArgs.some((args) => args.includes("--git-common-dir")));
        const siblingRefs = yield* driver.listRefs({ cwd: siblingPath });
        const createdRef = siblingRefs.refs.find((ref) => ref.name === "feature/cache-created");
        assert.isDefined(createdRef?.worktreePath);
        assert.equal(
          NodeFS.realpathSync.native(createdRef!.worktreePath!),
          NodeFS.realpathSync.native(worktreePath),
        );
        assert.isTrue(siblingRefs.hasPrimaryRemote);
        assert.isTrue(siblingRefs.refs.find((ref) => ref.name === "cache-sibling")?.current);
        const statusAfter = yield* driver.statusDetailsLocal(siblingPath);
        assert.isTrue(statusAfter.hasOriginRemote);
        assert.isTrue(statusAfter.isDefaultBranch);
        const creatorRefs = yield* driver.listRefs({ cwd });
        assert.isTrue(creatorRefs.refs.find((ref) => ref.name === "creator-current")?.current);
        assert.isFalse(creatorRefs.refs.find((ref) => ref.name === initialBranch)?.current);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["branch", "detached", "nested", "aliased-root", "aliased-nested"] as const)(
  "refuses worktrees from folders the repository does not track, checked from %s",
  (location) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        if (location === "detached") yield* git(cwd, ["checkout", "--detach"]);
        const isNested = location === "nested" || location === "aliased-nested";
        const physicalCwd = isNested ? path.join(cwd, "nested") : cwd;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(physicalCwd, { recursive: true });
        const isAliased = location === "aliased-root" || location === "aliased-nested";
        const creationCwd = isAliased
          ? path.join(yield* makeTmpDir("git-alias-"), "link")
          : physicalCwd;
        if (isAliased) NodeFS.symlinkSync(physicalCwd, creationCwd, "junction");
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cold");

        const created = yield* driver
          .createWorktree({
            cwd: creationCwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/cold",
          })
          .pipe(Effect.result);

        if (isNested) {
          assert.isTrue(Result.isFailure(created));
          if (Result.isFailure(created)) {
            assert.include(created.failure.message, creationCwd);
            assert.include(created.failure.message, NodeFS.realpathSync.native(cwd));
          }
          assert.isFalse(yield* fs.exists(worktreePath));
          assert.isEmpty(yield* git(cwd, ["branch", "--list", "feature/cold"]));
          return;
        }
        assert.isTrue(Result.isSuccess(created));
        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 1);
        assert.isFalse(spawnedArgs.some((args) => args.includes("--show-toplevel")));
        assert.isFalse(spawnedArgs.some((args) => args.includes("symbolic-ref")));
        spawnedArgs.length = 0;
        const originalStatus = yield* driver.statusDetailsLocal(creationCwd);
        assert.equal(originalStatus.branch, location === "detached" ? null : initialBranch);
        const originalRefs = yield* driver.listRefs({ cwd: creationCwd });
        assert.equal(originalRefs.isAtRepositoryRoot, !isNested);
        assert.deepStrictEqual(
          originalRefs.refs.filter((ref) => ref.current).map((ref) => ref.name),
          location === "detached" ? [] : [initialBranch],
        );
        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 1);
        const refs = yield* driver.listRefs({ cwd: worktreePath });
        assert.isTrue(refs.refs.find((ref) => ref.name === "feature/cold")?.current);
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { trackedOn: "HEAD", otherCase: false, tracked: true },
  { trackedOn: "start point", otherCase: false, tracked: true },
  { trackedOn: "HEAD", otherCase: true, tracked: true },
  { trackedOn: "start point", otherCase: true, tracked: true },
  // A file only added holds no worktree: the commit it checks out lacks the folder.
  { trackedOn: "index", otherCase: true, tracked: false },
] as const)(
  "creates a worktree from a subfolder tracked on its $trackedOn (other case: $otherCase): $tracked",
  ({ trackedOn, otherCase, tracked }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        // As on a case-insensitive filesystem, whatever this one is.
        yield* git(cwd, ["config", "core.ignorecase", "true"]);
        const packagePath = path.join(cwd, "packages", "app");
        if (trackedOn === "start point") yield* git(cwd, ["checkout", "-b", "package"]);
        yield* writeTextFile(packagePath, "package.json", "{}\n");
        yield* git(cwd, ["add", "."]);
        if (trackedOn !== "index") yield* git(cwd, ["commit", "-m", "package"]);
        if (trackedOn === "start point") {
          yield* git(cwd, ["checkout", initialBranch]);
          // Untracked files keep the folder on disk after the checkout drops it.
          yield* writeTextFile(path.join(packagePath, "node_modules"), "dep.js", "");
        }
        let creationCwd = packagePath;
        if (otherCase) {
          // Through another name, so a case-insensitive filesystem renames it too.
          yield* fs.rename(path.join(cwd, "packages"), path.join(cwd, "renaming"));
          yield* fs.rename(path.join(cwd, "renaming"), path.join(cwd, "Packages"));
          creationCwd = path.join(cwd, "Packages", "app");
        }
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "package");

        const created = yield* driver
          .createWorktree({
            cwd: creationCwd,
            path: worktreePath,
            refName: trackedOn === "start point" ? "package" : initialBranch,
            newRefName: "feature/package",
          })
          .pipe(Effect.result);

        assert.equal(Result.isSuccess(created), tracked);
        assert.equal(
          yield* fs.exists(path.join(worktreePath, "packages", "app", "package.json")),
          tracked,
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("before a fetch, accepts a subfolder the start point tracks as last fetched", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const packagePath = path.join(cwd, "packages", "app");
      yield* git(cwd, ["checkout", "-b", "fetched"]);
      yield* writeTextFile(packagePath, "package.json", "{}\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "package"]);
      // Never reached: the check reads the tracking branch an earlier fetch left.
      yield* git(cwd, ["remote", "add", "origin", path.join(cwd, "unreachable")]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "fetched"]);
      yield* git(cwd, ["checkout", initialBranch]);
      yield* git(cwd, ["branch", "-D", "fetched"]);
      yield* writeTextFile(path.join(packagePath, "node_modules"), "dep.js", "");

      const check = (beforeFetch: boolean) =>
        driver
          .checkWorktreeSource({ cwd: packagePath, refName: initialBranch, beforeFetch })
          .pipe(Effect.result);

      assert.isTrue(Result.isFailure(yield* check(false)));
      assert.isTrue(Result.isSuccess(yield* check(true)));
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("reads the project's own repository when the server inherited GIT_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir();
      const other = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* initRepoWithCommit(other);
      yield* git(other, ["switch", "-c", "other-repository"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      vi.stubEnv("GIT_DIR", path.join(other, ".git"));
      assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, initialBranch);
      const refs = yield* driver.listRefs({ cwd });
      assert.isFalse(refs.refs.some((ref) => ref.name === "other-repository"));
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["an existing", "a new"] as const)(
  "follows a checkout of %s branch made outside the driver after refs were cached",
  (branch) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        if (branch === "an existing") yield* git(cwd, ["branch", "feature/outside"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.listRefs({ cwd });

        yield* git(
          cwd,
          branch === "an existing"
            ? ["switch", "feature/outside"]
            : ["switch", "-c", "feature/outside"],
        );

        const refs = (yield* driver.listRefs({ cwd })).refs;
        const previous = refs.find((ref) => ref.name === initialBranch);
        assert.isTrue(refs.find((ref) => ref.name === "feature/outside")?.current);
        assert.isFalse(previous?.current);
        assert.isNull(previous?.worktreePath ?? null);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["on a branch", "detached", "unborn"] as const)(
  "reuses the cached repository layout for review requests when %s",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const discoveries = () => {
          const spawned = (matches: (args: ReadonlyArray<string>) => boolean) =>
            spawnedArgs.filter(matches).length;
          const counts = {
            commonDir: spawned((args) => args.includes("--git-common-dir")),
            worktreeRoot: spawned((args) => args.includes("--show-toplevel")),
            branch: spawned((args) => args.includes("symbolic-ref") && args.includes("HEAD")),
          };
          spawnedArgs.length = 0;
          return counts;
        };
        const warm = { commonDir: 0, worktreeRoot: 0, branch: 0 };
        const branchRead = { ...warm, branch: 1 };
        const cwd = yield* makeTmpDir();
        if (state === "unborn") {
          yield* git(cwd, ["init", "-b", "main"]);
          yield* git(cwd, ["config", "user.email", "test@test.com"]);
          yield* git(cwd, ["config", "user.name", "Test"]);
        } else {
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "committed.txt", "committed\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "add file"]);
          if (state === "detached") yield* git(cwd, ["checkout", "--detach"]);
        }
        yield* writeTextFile(cwd, "new.txt", "new\n");
        spawnedArgs.length = 0;

        const workingTreeFile = {
          cwd,
          file: { path: "new.txt", previousPath: null, sourceKind: "working-tree" },
        } as const;
        const workingTree = yield* driver.getReviewDiffPreview(workingTreeFile);
        assert.deepStrictEqual(discoveries(), { commonDir: 1, worktreeRoot: 1, branch: 0 });
        assert.deepStrictEqual(
          workingTree.sources
            .find((source) => source.kind === "working-tree")!
            .files!.map((file) => file.path),
          ["new.txt"],
        );
        yield* driver.getReviewDiffPreview(workingTreeFile);
        assert.deepStrictEqual(discoveries(), warm);

        if (state !== "unborn") {
          const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          const commit = yield* driver.getReviewDiffPreview({
            cwd,
            commitSha,
            file: { path: "committed.txt", previousPath: null, sourceKind: "commit" },
          });
          assert.deepStrictEqual(discoveries(), warm);
          assert.include(commit.sources[0]!.diff, "+committed");
        }

        const headRef = (preview: Effect.Success<ReturnType<typeof driver.getReviewDiffPreview>>) =>
          preview.sources.find((entry) => entry.kind === "branch-range")!.headRef;
        const general = yield* driver.getReviewDiffPreview({ cwd });
        assert.deepStrictEqual(discoveries(), branchRead);
        assert.equal(
          headRef(general),
          state === "detached" ? "HEAD" : yield* git(cwd, ["branch", "--show-current"]),
        );

        // A checkout made outside the driver is visible to the next request.
        if (state !== "detached") yield* git(cwd, ["checkout", "-b", "outside-checkout"]);
        const afterCheckout = yield* driver.getReviewDiffPreview({ cwd });
        assert.deepStrictEqual(discoveries(), branchRead);
        if (state !== "detached") assert.equal(headRef(afterCheckout), "outside-checkout");

        // A file read under that preview reuses its merge base instead of resolving it again.
        const { mergeBase } = afterCheckout.sources.find((entry) => entry.kind === "branch-range")!;
        assert.match(mergeBase!, /^[0-9a-f]{40}$/);
        // A commit before the file read, even a first one, must not move the base under the
        // preview's file list.
        yield* git(cwd, ["add", "new.txt"]);
        yield* git(cwd, ["commit", "-m", "commit new file"]);
        const branchFile = yield* driver.getReviewDiffPreview({
          cwd,
          mergeBase: mergeBase!,
          file: { path: "new.txt", previousPath: null, sourceKind: "branch-range" },
        });
        assert.isFalse(spawnedArgs.some((args) => args.includes("merge-base")));
        assert.deepStrictEqual(discoveries(), warm);
        assert.deepStrictEqual(
          branchFile.sources
            .find((source) => source.kind === "branch-range")!
            .files!.map((file) => file.path),
          ["new.txt"],
        );

        yield* driver.getReviewBranchCommits({ cwd });
        assert.deepStrictEqual(discoveries(), branchRead);

        // A cached layout must not outlive a removed cwd.
        yield* (yield* FileSystem.FileSystem).remove(cwd, { recursive: true });
        assert.isEmpty((yield* driver.getReviewDiffPreview(workingTreeFile)).sources);
        assert.isEmpty((yield* driver.getReviewDiffPreview({ cwd })).sources);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { change: "checks out another branch", at: "divergence", published: false },
  { change: "prunes the upstream", at: "divergence", published: false },
  { change: "corrupts the upstream ref", at: "divergence", published: false },
  { change: "prunes the upstream", at: "destination", published: true },
] as const)(
  "pushes the branch status read when a fetch or checkout $change during the $at read",
  ({ change, at, published }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        let compared = false;
        let changed = false;
        const spawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          const divergence = args.includes("--left-right");
          // The destination reads the branch's upstream again after the divergence read.
          const reached =
            at === "divergence" ? divergence : compared && args.includes("topic@{upstream}");
          compared ||= divergence;
          if (!changed && reached) {
            changed = true;
            const gitDir = NodeChildProcess.execFileSync("git", ["rev-parse", "--git-dir"], {
              cwd,
              encoding: "utf8",
            }).trim();
            if (change === "corrupts the upstream ref") {
              NodeFS.writeFileSync(
                NodePath.join(cwd, gitDir, "refs/remotes/origin/topic"),
                `${"1".repeat(40)}\n`,
              );
            } else {
              NodeChildProcess.spawnSync(
                "git",
                change === "prunes the upstream"
                  ? ["update-ref", "-d", "refs/remotes/origin/topic"]
                  : ["checkout", "--quiet", "other"],
                { cwd },
              );
            }
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["checkout", "--quiet", "-b", "topic"]);
        yield* git(cwd, ["push", "--quiet", "-u", "origin", "topic"]);
        yield* writeTextFile(cwd, "topic.txt", "topic\n");
        yield* git(cwd, ["add", "topic.txt"]);
        yield* git(cwd, ["commit", "--quiet", "-m", "topic work"]);
        const topicHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        // With nothing to push, a pruned upstream still means the remote branch may be gone.
        if (published) yield* git(cwd, ["push", "--quiet", "origin", "topic"]);
        // Another branch on top of topic, tracking the same upstream, that a push must not publish.
        yield* git(cwd, ["checkout", "--quiet", "-b", "other", "--track", "origin/topic"]);
        yield* git(cwd, ["reset", "--quiet", "--hard", "topic"]);
        yield* git(cwd, ["commit", "--quiet", "--allow-empty", "-m", "other work"]);
        yield* git(cwd, ["checkout", "--quiet", "topic"]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.isTrue(changed);
        assert.deepInclude(pushed, { status: "pushed", branch: "topic" });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
          topicHead,
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("resolves a branch's base once while its refs and branch config are unchanged", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      let failRemoteLookup = false;
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
        spawnedArgs.push(command.args.map(String));
        return failRemoteLookup && command.args.includes("remote")
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "spawn",
              }),
            )
          : delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* writeTextFile(cwd, "feature.txt", "feature\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "feature"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.oni-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      spawnedArgs.length = 0;

      // One thread switch: two local status reads and the two diff preview passes.
      yield* driver.statusDetailsLocal(cwd);
      yield* driver.statusDetailsLocal(cwd);
      yield* writeTextFile(cwd, "feature.txt", "edited\n");
      const tracked = yield* driver.getReviewDiffPreview({ cwd, trackedOnly: true });
      assert.isDefined(tracked.completionToken);
      assert.equal(lookups(), 1);
      // The complete pass reuses the tracked pass's base but reads the reverted edit again.
      yield* writeTextFile(cwd, "feature.txt", "feature\n");
      const complete = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: tracked.completionToken!,
      });
      assert.isFalse(spawnedArgs.some((args) => args.includes("merge-base")));
      assert.equal(lookups(), 0);
      assert.isUndefined(complete.incomplete);
      const workingTreePaths = (result: typeof complete) =>
        result.sources
          .find((source) => source.kind === "working-tree")!
          .files!.map((file) => file.path);
      assert.deepStrictEqual(workingTreePaths(tracked), ["feature.txt"]);
      assert.deepStrictEqual(workingTreePaths(complete), []);
      // A token is used once, and untracked files are still diffed when there are some.
      yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
      const second = yield* driver.getReviewDiffPreview({ cwd, trackedOnly: true });
      const withUntracked = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: second.completionToken!,
      });
      assert.include(
        withUntracked.sources.flatMap((source) => source.files?.map((file) => file.path) ?? []),
        "untracked.txt",
      );
      const reused = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: tracked.completionToken!,
      });
      assert.deepStrictEqual(reused.sources, withUntracked.sources);
      yield* (yield* FileSystem.FileSystem).remove(`${cwd}/untracked.txt`);
      // A checkout between the passes resolves the new branch's base instead of reusing it.
      const beforeCheckout = yield* driver.getReviewDiffPreview({ cwd, trackedOnly: true });
      yield* git(cwd, ["checkout", initialBranch]);
      yield* writeTextFile(cwd, "advanced.txt", "advanced\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "advance"]);
      yield* git(cwd, ["checkout", "-b", "other"]);
      const afterCheckout = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: beforeCheckout.completionToken!,
      });
      assert.deepStrictEqual(
        afterCheckout.sources,
        (yield* driver.getReviewDiffPreview({ cwd })).sources,
      );
      yield* git(cwd, ["checkout", "feature/x"]);
      // So does a merge that moves HEAD on the same branch.
      const beforeMerge = yield* driver.getReviewDiffPreview({ cwd, trackedOnly: true });
      yield* git(cwd, ["merge", "--no-edit", initialBranch]);
      const afterMerge = yield* driver.getReviewDiffPreview({
        cwd,
        completionToken: beforeMerge.completionToken!,
      });
      assert.deepStrictEqual(
        afterMerge.sources,
        (yield* driver.getReviewDiffPreview({ cwd })).sources,
      );
      yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
      yield* git(cwd, ["branch", "-f", initialBranch, `${initialBranch}~1`]);
      yield* driver.statusDetailsLocal(cwd);
      spawnedArgs.length = 0;

      // Git for Windows' no-op `fetch --dry-run` touches a refs directory without moving a ref.
      NodeFS.utimesSync(`${cwd}/.git/refs/heads`, 1_893_456_000, 1_893_456_000);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, ["config", "branch.feature/x.oni-merge-base-ref", "refs/heads/main"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      const includeDir = yield* makeTmpDir();
      const includedConfig = `${includeDir}/included.gitconfig`;
      yield* git(cwd, ["config", "include.path", includedConfig]);
      yield* driver.statusDetailsLocal(cwd);
      lookups();
      yield* git(cwd, [
        "config",
        "--file",
        includedConfig,
        "branch.feature/x.oni-merge-base",
        "main",
      ]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      // A fallback forced by a failed remote lookup is resolved again once git recovers.
      yield* git(cwd, [
        "config",
        "--file",
        includedConfig,
        "--unset",
        "branch.feature/x.oni-merge-base",
      ]);
      yield* git(cwd, ["config", "--unset", "branch.feature/x.oni-merge-base-ref"]);
      failRemoteLookup = true;
      yield* driver.getReviewDiffPreview({ cwd });
      failRemoteLookup = false;
      lookups();
      yield* driver.getReviewDiffPreview({ cwd });
      yield* driver.getReviewDiffPreview({ cwd });
      assert.equal(lookups(), 1);

      // A base deleted within one mtime tick still changes the stamp: it lists each loose ref.
      const fileSystem = yield* FileSystem.FileSystem;
      const headsDir = `${cwd}/.git/refs/heads`;
      yield* git(cwd, ["branch", "base-a", "HEAD~1"]);
      yield* git(cwd, ["config", "branch.feature/x.oni-merge-base-ref", "refs/heads/base-a"]);
      assert.equal((yield* driver.statusDetailsLocal(cwd)).aheadCount, 1);
      const headsStat = fileSystem.stat(headsDir).pipe(
        Effect.map((info) => ({
          ino: Option.getOrNull(info.ino),
          size: info.size,
          mtime: Option.getOrThrow(info.mtime).getTime(),
        })),
      );
      const before = yield* headsStat;
      yield* git(cwd, ["branch", "-m", "base-a", "base-b"]);
      // Seconds mid-millisecond, since a Date's ms can round down a millisecond on the way.
      const restored = (before.mtime + 0.5) / 1000;
      yield* fileSystem.utimes(headsDir, restored, restored);
      // The refs directory looks untouched, so only the loose-ref listing notices the rename.
      assert.deepStrictEqual(yield* headsStat, before);
      assert.equal((yield* driver.statusDetailsLocal(cwd)).aheadCount, 1);

      // A base is chosen by which refs exist, so one that only moves keeps the cached choice.
      yield* git(cwd, ["config", "branch.feature/x.oni-merge-base-ref", "refs/heads/base-b"]);
      yield* driver.statusDetailsLocal(cwd);
      lookups();
      yield* git(cwd, ["branch", "-f", "base-b", "HEAD"]);
      assert.equal((yield* driver.statusDetailsLocal(cwd)).aheadCount, 0);
      assert.equal(lookups(), 0);

      // A legacy symlinked origin/HEAD names its target relative to the git dir, not its folder.
      if (symlinksSupported) {
        yield* git(cwd, ["config", "--unset", "branch.feature/x.oni-merge-base-ref"]);
        yield* git(cwd, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/develop", "HEAD~1"]);
        const remoteHead = `${cwd}/.git/refs/remotes/origin/HEAD`;
        NodeFS.symlinkSync("refs/remotes/origin/main", remoteHead);
        assert.equal((yield* driver.statusDetailsLocal(cwd)).aheadCount, 0);
        NodeFS.unlinkSync(remoteHead);
        NodeFS.symlinkSync("refs/remotes/origin/develop", remoteHead);
        assert.equal((yield* driver.statusDetailsLocal(cwd)).aheadCount, 1);
      }

      // Reftable keeps refs/heads as a placeholder file, which must not turn the cache off.
      if (gitHasReftable) {
        const reftableCwd = yield* makeTmpDir();
        yield* commitInitialRepo(reftableCwd, ["--ref-format=reftable"]);
        yield* git(reftableCwd, ["checkout", "-b", "feature/x"]);
        yield* writeTextFile(reftableCwd, "feature.txt", "feature\n");
        yield* git(reftableCwd, ["add", "."]);
        yield* git(reftableCwd, ["commit", "-m", "feature"]);
        yield* driver.statusDetailsLocal(reftableCwd);
        lookups();
        yield* driver.statusDetailsLocal(reftableCwd);
        assert.equal(lookups(), 0);
      }

      // A nested status read's ahead count and branch totals share one refs stamp.
      const nested = `${cwd}/nested`;
      yield* fileSystem.makeDirectory(nested);
      yield* driver.statusDetailsLocal(cwd);
      spawnedArgs.length = 0;
      yield* driver.statusDetailsLocal(nested, { includeBranchChanges: true });
      assert.equal(
        spawnedArgs.filter((args) => args.includes("config") && args.includes("--list")).length,
        1,
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

describe("pullCurrentBranch", () => {
  // A fast-forward that prints over 1 MB takes thousands of files, so the real pull's output is
  // padded past the cap instead.
  const withPaddedPull = (
    stream: "stdout" | "stderr",
    onPull?: (args: ReadonlyArray<string>) => void,
  ) =>
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const padding = new Uint8Array(1_000_001).fill(0x20);
      const paddingSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          const isPull =
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("pull") &&
            command.args.includes("--ff-only");
          if (isPull) onPull?.(command.args.map(String));
          return isPull
            ? ChildProcessSpawner.makeHandle({
                ...handle,
                [stream]: Stream.concat(handle[stream], Stream.make(padding)),
              })
            : handle;
        }),
      );
      return yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, paddingSpawner),
      );
    });

  const cloneBehindRemote = Effect.gen(function* () {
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
    return {
      cwd,
      remote,
      updater,
      initialBranch,
      remoteHead: yield* git(updater, ["rev-parse", "HEAD"]),
    };
  });

  it.effect("resolves a status waiter when Pull claims its queued fetch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, remoteHead } = yield* cloneBehindRemote;
        const blockers: string[] = [];
        for (let index = 0; index < 4; index++) {
          const blocker = yield* cloneBehindRemote;
          blockers.push(NodeFS.realpathSync.native(blocker.cwd));
        }
        const targetPath = NodeFS.realpathSync.native(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const release = yield* Deferred.make<void>();
        const blockersStarted = yield* Deferred.make<void>();
        const targetEntered = yield* Deferred.make<void>();
        let running = 0;
        let targetFetches = 0;
        let waiterSucceeded = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command) || !command.args.includes("fetch"))
              return handle;
            const commandCwd = String(command.options.cwd);
            if (commandCwd === targetPath) targetFetches++;
            if (blockers.includes(commandCwd)) {
              running++;
              if (running === 4) yield* Deferred.succeed(blockersStarted, undefined);
              yield* Deferred.await(release);
            }
            return handle;
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "GitVcsDriver.fetchRemoteForStatus.wait") {
              const attribute = span.attribute.bind(span);
              span.attribute = (key, value) => {
                attribute(key, value);
                if (key === "statusFetch.joining") Deferred.doneUnsafe(targetEntered, Effect.void);
              };
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                waiterSucceeded = Exit.isSuccess(exit);
                end(endTime, exit);
              };
            }
            return span;
          },
        });
        const blockerStatuses = yield* Effect.forEach(blockers, (blocker) =>
          driver.statusDetailsRemote(blocker).pipe(Effect.forkChild),
        );
        yield* Effect.gen(function* () {
          yield* Deferred.await(blockersStarted);
          const status = yield* driver
            .statusDetailsRemote(cwd)
            .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(targetEntered);
          const pull = yield* driver.pullCurrentBranch(cwd);
          const refreshed = yield* Fiber.join(status);
          assert.equal(pull.status, "pulled");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
          assert.isTrue(waiterSucceeded);
          assert.equal(refreshed.behindCount, 0);
          assert.equal(targetFetches, 0);
        }).pipe(
          // Windows cannot remove a folder a fetch still runs in, so the held fetches finish.
          Effect.ensuring(
            Deferred.succeed(release, undefined).pipe(
              Effect.andThen(Fiber.awaitAll(blockerStatuses)),
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("remote status reads one branch when a checkout lands during its fetch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, initialBranch } = yield* cloneBehindRemote;
        const targetPath = NodeFS.realpathSync.native(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fetchHeld = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let held = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              !held &&
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("fetch") &&
              String(command.options.cwd) === targetPath
            ) {
              held = true;
              yield* Deferred.succeed(fetchHeld, undefined);
              yield* Deferred.await(release);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const status = yield* driver.statusDetailsRemote(cwd).pipe(Effect.forkChild);
        yield* Deferred.await(fetchHeld);
        yield* git(cwd, ["checkout", "-b", "no-upstream"]);
        yield* writeTextFile(cwd, "moved.txt", "moved\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "moved"]);
        yield* Deferred.succeed(release, undefined);
        const details = yield* Fiber.join(status);
        assert.deepInclude(details, {
          branch: initialBranch,
          upstreamRef: `origin/${initialBranch}`,
          aheadCount: 0,
          behindCount: 1,
        });
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("local status counts ahead on the branch it read when a checkout follows", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "feature"]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const lookupHeld = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let held = false;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              !held &&
              ChildProcess.isStandardCommand(command) &&
              command.args.includes("branch.feature.oni-merge-base-ref")
            ) {
              held = true;
              yield* Deferred.succeed(lookupHeld, undefined);
              yield* Deferred.await(release);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const status = yield* driver.statusDetailsLocal(cwd).pipe(Effect.forkChild);
        yield* Deferred.await(lookupHeld);
        yield* git(cwd, ["checkout", "-b", "moved"]);
        yield* writeTextFile(cwd, "moved.txt", "moved\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "moved"]);
        yield* Deferred.succeed(release, undefined);
        assert.deepInclude(yield* Fiber.join(status), { branch: "feature", aheadCount: 1 });
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  const claimedFetchFallbacks = ["diverged", "interrupted", "upstream-only"] as const;

  it.effect.each(claimedFetchFallbacks)(
    "falls back to the claimed status fetch when Pull is %s",
    (failure) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { cwd, updater, remoteHead } = yield* cloneBehindRemote;
          if (failure === "upstream-only") {
            yield* git(updater, ["push", "origin", "HEAD:refs/heads/other"]);
            yield* writeTextFile(cwd, ".git/refs/remotes/origin/other.lock", "");
          }
          if (failure === "diverged") {
            yield* writeTextFile(cwd, "local.txt", "local\n");
            yield* git(cwd, ["add", "local.txt"]);
            yield* git(cwd, ["commit", "-m", "local commit"]);
          }
          const blockers: string[] = [];
          for (let index = 0; index < 4; index++) {
            const blocker = yield* cloneBehindRemote;
            blockers.push(NodeFS.realpathSync.native(blocker.cwd));
          }
          const targetPath = NodeFS.realpathSync.native(cwd);
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const release = yield* Deferred.make<void>();
          const blockersStarted = yield* Deferred.make<void>();
          const targetEntered = yield* Deferred.make<void>();
          const targetFetchStarted = yield* Deferred.make<void>();
          const pullBeforeFetch = yield* Deferred.make<void>();
          const releasePull = yield* Deferred.make<void>();
          let running = 0;
          let targetFetches = 0;
          let waiterSucceeded = false;
          let targetFetchExitCode: number | undefined;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (ChildProcess.isStandardCommand(command)) {
                const commandCwd = NodeFS.realpathSync.native(String(command.options.cwd));
                if (
                  commandCwd === targetPath &&
                  failure === "interrupted" &&
                  command.args[0] === "rev-parse" &&
                  command.args[1] === "HEAD" &&
                  command.args.length === 2
                ) {
                  yield* Deferred.succeed(pullBeforeFetch, undefined);
                  yield* Deferred.await(releasePull);
                }
              }
              const handle = yield* delegate.spawn(command);
              if (
                !ChildProcess.isStandardCommand(command) ||
                !command.args.includes("--no-write-fetch-head")
              )
                return handle;
              const commandCwd = String(command.options.cwd);
              if (commandCwd === targetPath) {
                targetFetches++;
                yield* Deferred.succeed(targetFetchStarted, undefined);
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: handle.exitCode.pipe(
                    Effect.tap((exitCode) =>
                      Effect.sync(() => {
                        targetFetchExitCode = exitCode;
                      }),
                    ),
                  ),
                });
              }
              if (blockers.includes(commandCwd)) {
                running++;
                if (running === 4) yield* Deferred.succeed(blockersStarted, undefined);
                yield* Deferred.await(release);
              }
              return handle;
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          const tracer = Tracer.make({
            span(options) {
              const span = new Tracer.NativeSpan(options);
              if (options.name === "GitVcsDriver.fetchRemoteForStatus.wait") {
                const attribute = span.attribute.bind(span);
                span.attribute = (key, value) => {
                  attribute(key, value);
                  if (key === "statusFetch.joining")
                    Deferred.doneUnsafe(targetEntered, Effect.void);
                };
                const end = span.end.bind(span);
                span.end = (endTime, exit) => {
                  waiterSucceeded = Exit.isSuccess(exit);
                  end(endTime, exit);
                };
              }
              return span;
            },
          });
          const blockerStatuses = yield* Effect.forEach(blockers, (blocker) =>
            driver.statusDetailsRemote(blocker).pipe(Effect.forkChild),
          );
          yield* Effect.gen(function* () {
            yield* Deferred.await(blockersStarted);
            const status = yield* driver
              .statusDetailsRemote(cwd)
              .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(targetEntered);
            if (failure === "interrupted") {
              const pull = yield* driver.pullCurrentBranch(cwd).pipe(Effect.forkChild);
              yield* Deferred.await(pullBeforeFetch);
              yield* Fiber.interrupt(pull);
              const exit = yield* Fiber.await(pull);
              assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
            } else if (failure === "upstream-only") {
              assert.equal((yield* driver.pullCurrentBranch(cwd)).status, "pulled");
              yield* (yield* FileSystem.FileSystem).remove(
                `${cwd}/.git/refs/remotes/origin/other.lock`,
              );
            } else {
              const error = yield* Effect.flip(driver.pullCurrentBranch(cwd));
              assert.equal(error.operation, "GitVcsDriver.pullCurrentBranch.pull");
            }
            assert.equal(targetFetches, 0);
            yield* Deferred.succeed(release, undefined);
            yield* Deferred.await(targetFetchStarted);
            assert.isTrue((yield* Fiber.join(status)).isRepo);
            assert.isTrue(waiterSucceeded);
            assert.equal(targetFetches, 1);
            assert.equal(targetFetchExitCode, 0);
            if (failure === "upstream-only") {
              assert.equal(yield* git(cwd, ["rev-parse", "refs/remotes/origin/other"]), remoteHead);
            }
          }).pipe(
            // Windows cannot remove a folder a fetch still runs in, so the held fetches finish.
            Effect.ensuring(
              Effect.all([
                Deferred.succeed(release, undefined),
                Deferred.succeed(releasePull, undefined),
              ]).pipe(Effect.andThen(Fiber.awaitAll(blockerStatuses))),
            ),
          );
        }),
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { checkout: false, name: "waits for a running status fetch before starting Pull" },
    // The branch read before the wait is the one Pull names, so it must still be checked out.
    {
      checkout: true,
      name: "refuses Pull when a checkout lands while it waits for a status fetch",
    },
  ])("$name", ({ checkout }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, remoteHead } = yield* cloneBehindRemote;
        const targetPath = NodeFS.realpathSync.native(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fetchStarted = yield* Deferred.make<void>();
        const releaseFetch = yield* Deferred.make<void>();
        const pullResolvedCommonDir = yield* Deferred.make<void>();
        const pullStarted = yield* Deferred.make<void>();
        const events: string[] = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) return yield* delegate.spawn(command);
            const target = NodeFS.realpathSync.native(String(command.options.cwd)) === targetPath;
            if (target && command.args.includes("pull")) {
              events.push("pull-spawn");
              yield* Deferred.succeed(pullStarted, undefined);
            }
            const handle = yield* delegate.spawn(command);
            if (target && command.args.includes("fetch")) {
              yield* Deferred.succeed(fetchStarted, undefined);
              yield* Deferred.await(releaseFetch);
              yield* handle.exitCode;
              events.push("fetch-exit");
            }
            return handle;
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "resolveGitCommonDir") {
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                end(endTime, exit);
                Deferred.doneUnsafe(pullResolvedCommonDir, Effect.void);
              };
            }
            return span;
          },
        });
        yield* Effect.gen(function* () {
          const status = yield* driver.statusDetailsRemote(cwd).pipe(Effect.forkChild);
          yield* Deferred.await(fetchStarted);
          const pull = yield* driver
            .pullCurrentBranch(cwd)
            .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(pullResolvedCommonDir);
          assert.isFalse(yield* Deferred.isDone(pullStarted));
          assert.isUndefined(pull.pollUnsafe());
          if (checkout) {
            const before = yield* git(cwd, ["rev-parse", "HEAD"]);
            yield* git(cwd, ["checkout", "-b", "elsewhere"]);
            yield* Deferred.succeed(releaseFetch, undefined);
            const error = yield* Fiber.join(pull).pipe(Effect.flip);
            assert.match(error.message, /branch changed/i);
            assert.equal(yield* git(cwd, ["rev-parse", "elsewhere"]), before);
            assert.notInclude(events, "pull-spawn");
            // Its second fetch is still running, and Windows cannot remove a folder in use.
            yield* Fiber.await(status);
            return;
          }
          yield* Deferred.succeed(releaseFetch, undefined);
          const result = yield* Fiber.join(pull);
          assert.equal(result.status, "pulled");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
          assert.deepEqual(events, ["fetch-exit", "pull-spawn"]);
        }).pipe(Effect.ensuring(Deferred.succeed(releaseFetch, undefined)));
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "never publishes a fetched ref before its objects when Git cannot start the hook",
    () =>
      Effect.gen(function* () {
        const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
        const trackingRef = `refs/remotes/origin/${initialBranch}`;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const readableAtExit: boolean[] = [];
        const readable = () => {
          try {
            NodeChildProcess.execFileSync("git", ["-C", cwd, "cat-file", "-e", trackingRef], {
              stdio: "ignore",
            });
            return true;
          } catch {
            return false;
          }
        };
        // A noexec mount: neither a probe nor Git may execute the hook, though chmod succeeds.
        const noexec = (hook: string) => {
          if (NodeFS.existsSync(hook)) NodeFS.chmodSync(hook, 0o644);
        };
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) return yield* delegate.spawn(command);
            if (command.command.endsWith("reference-transaction")) noexec(command.command);
            for (const arg of command.args.map(String)) {
              if (arg.startsWith("core.hooksPath=") && arg !== "core.hooksPath=/dev/null") {
                noexec(`${arg.slice("core.hooksPath=".length)}/reference-transaction`);
              }
            }
            const handle = yield* delegate.spawn(command);
            if (!command.args.includes("--no-write-fetch-head")) return handle;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.tap(() => Effect.sync(() => readableAtExit.push(readable()))),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* driver.statusDetailsRemote(cwd);

        assert.isNotEmpty(readableAtExit);
        assert.notInclude(readableAtExit, false);
        assert.equal(yield* git(cwd, ["rev-parse", trackingRef]), remoteHead);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not scan the working tree to pull", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const result = yield* driver.pullCurrentBranch(cwd);

      assert.deepEqual(result, {
        status: "pulled",
        refName: initialBranch,
        upstreamRef: `origin/${initialBranch}`,
      });
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
      // The status broadcast after a pull re-reads the working tree for the UI.
      assert.deepEqual(
        spawnedArgs.filter((args) => args.includes("status") || args.includes("--numstat")),
        [],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pulls a branch whose configured upstream's tracking ref is missing", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
      yield* git(cwd, ["update-ref", "-d", `refs/remotes/origin/${initialBranch}`]);
      const driver = yield* makeGitVcsDriverCore();

      const result = yield* driver.pullCurrentBranch(cwd);

      assert.deepEqual(result, {
        status: "pulled",
        refName: initialBranch,
        upstreamRef: `origin/${initialBranch}`,
      });
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pulls projects in subfolders of one checkout at the same time", () =>
    Effect.gen(function* () {
      const { cwd, remoteHead } = yield* cloneBehindRemote;
      const driver = yield* makeGitVcsDriverCore();
      const subfolders = ["a", "b", "c", "d"].map((name) => {
        NodeFS.mkdirSync(`${cwd}/${name}`);
        return `${cwd}/${name}`;
      });

      // Concurrent `git pull`s in one checkout share FETCH_HEAD and fail with
      // "Cannot fast-forward to multiple branches".
      const results = yield* Effect.forEach(subfolders, driver.pullCurrentBranch, {
        concurrency: "unbounded",
      });

      assert.deepEqual(results.map((result) => result.status).toSorted(), [
        "pulled",
        "skipped_up_to_date",
        "skipped_up_to_date",
        "skipped_up_to_date",
      ]);
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "pulls past an unrelated lock with custom fetch mapping=%s",
    (customMapping) =>
      Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const { cwd, updater, initialBranch, remoteHead } = yield* cloneBehindRemote;
        yield* git(cwd, ["tag", initialBranch]);
        yield* git(updater, ["push", "origin", "HEAD:refs/heads/other"]);
        const remoteName = customMapping ? "team/upstream" : "origin";
        const refPrefix = customMapping
          ? `refs/remotes/${remoteName}/mapped`
          : "refs/remotes/origin";
        if (customMapping) {
          yield* git(cwd, ["remote", "rename", "origin", remoteName]);
          yield* git(cwd, ["config", `remote.${remoteName}.fetch`, `+refs/heads/*:${refPrefix}/*`]);
          yield* git(cwd, ["update-ref", `${refPrefix}/${initialBranch}`, "HEAD"]);
        }
        const lock = `.git/${refPrefix}/other.lock`;
        yield* writeTextFile(cwd, lock, "");

        const result = yield* driver.pullCurrentBranch(cwd);

        assert.equal(result.status, "pulled");
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
        assert.equal(yield* git(cwd, ["rev-parse", `${refPrefix}/${initialBranch}`]), remoteHead);
        assert.isTrue(yield* fs.exists(`${cwd}/${lock}`));
        assert.equal(yield* fs.readFileString(`${cwd}/${lock}`), "");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["stdout", "stderr"] as const)(
    "reports a fast-forward whose %s passes the cap as pulled",
    (stream) =>
      Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* withPaddedPull(stream);
          yield* Effect.gen(function* () {
            const { cwd, remoteHead } = yield* cloneBehindRemote;

            const result = yield* driver.pullCurrentBranch(cwd);

            assert.equal(result.status, "pulled");
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
          }).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
        }),
      ).pipe(
        Effect.provide(
          layerServerConfig.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );

  it.effect("disables the fsmonitor and untracked cache for branch refresh status", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
      yield* git(cwd, ["fetch", "origin", initialBranch]);
      yield* writeTextFile(cwd, "untracked.txt", "local work");
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const statusArgs: string[][] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command) && command.args.includes("status")) {
          statusArgs.push(command.args.map(String));
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const result = yield* driver.refreshCheckedOutBranch({ cwd, targetCommit: remoteHead });

      assert.isFalse(result.moved);
      assert.deepEqual(statusArgs, [
        ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "status", "--porcelain"],
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  // A slow smudge filter (LFS) can hold the checkout past 30 seconds; killing it there leaves a
  // half-updated working tree. The automatic pulls and pull request refresh use these defaults.
  it.effect.each(["pull", "read-tree"] as const)(
    "lets a slow %s checkout finish instead of killing it at 30 seconds",
    (subcommand) =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { cwd, remoteHead } = yield* cloneBehindRemote;
        yield* git(cwd, ["fetch", "origin"]);
        const checkoutStarted = yield* Deferred.make<void>();
        const releaseCheckout = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command) || command.args[0] !== subcommand) {
              return handle;
            }
            yield* Deferred.succeed(checkoutStarted, undefined);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: Deferred.await(releaseCheckout).pipe(Effect.andThen(handle.exitCode)),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const move =
          subcommand === "pull"
            ? Effect.asVoid(driver.pullCurrentBranch(cwd))
            : Effect.asVoid(driver.refreshCheckedOutBranch({ cwd, targetCommit: remoteHead }));
        const moving = yield* move.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(checkoutStarted);
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.succeed(releaseCheckout, undefined);

        yield* Fiber.join(moving);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
      }).pipe(Effect.provide(layerTest)),
  );

  // Another branch at the same commit must keep its tip whether it is switched in before or during the move.
  it.effect.each(["before", "during"] as const)(
    "moves only the expected branch when another is switched in %s the refresh",
    (when) =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote;
        yield* git(cwd, ["fetch", "origin"]);
        const originalHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["branch", "separate-work"]);
        const moveStarted = yield* Deferred.make<void>();
        const releaseMove = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "read-tree") {
              return handle;
            }
            yield* Deferred.succeed(moveStarted, undefined);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: Deferred.await(releaseMove).pipe(Effect.andThen(handle.exitCode)),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const external = yield* GitVcsDriver.GitVcsDriver;
        const switchToSeparateWork = external.execute({
          operation: "GitVcsDriver.test.switch",
          cwd,
          args: ["switch", "separate-work"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });

        if (when === "before") yield* switchToSeparateWork;
        const moving = yield* driver
          .refreshCheckedOutBranch({ cwd, branch: initialBranch, targetCommit: remoteHead })
          .pipe(Effect.forkChild({ startImmediately: true }));
        if (when === "during") {
          yield* Deferred.await(moveStarted);
          assert.notEqual((yield* switchToSeparateWork).exitCode, 0);
        }
        yield* Deferred.succeed(releaseMove, undefined);
        const refreshed = yield* Fiber.join(moving);

        assert.equal(yield* git(cwd, ["rev-parse", "separate-work"]), originalHead);
        assert.equal(refreshed.moved, when === "during");
        assert.equal(
          yield* git(cwd, ["rev-parse", initialBranch]),
          when === "during" ? remoteHead : originalHead,
        );
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }).pipe(Effect.provide(layerTest)),
  );
});

it.effect("a ref list started after a checkout does not join the branch read from before it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const listing = yield* Deferred.make<void>();
      let holdBranchRead = false;
      let signalListing = false;
      // The held read has exited, so its output names the branch before the checkout.
      const holdingSpawner = ChildProcessSpawner.make((command) => {
        const held =
          holdBranchRead &&
          ChildProcess.isStandardCommand(command) &&
          String(command.args[0]) === "symbolic-ref";
        if (held) holdBranchRead = false;
        // The ref scan runs beside the branch read, so the list has asked for the branch by now.
        if (
          signalListing &&
          ChildProcess.isStandardCommand(command) &&
          command.args.map(String).includes("for-each-ref")
        ) {
          signalListing = false;
          return Deferred.succeed(listing, undefined).pipe(Effect.andThen(delegate.spawn(command)));
        }
        return held
          ? delegate
              .spawn(command)
              .pipe(
                Effect.tap((handle) =>
                  handle.exitCode.pipe(
                    Effect.andThen(Deferred.succeed(entered, undefined)),
                    Effect.andThen(Deferred.await(release)),
                  ),
                ),
              )
          : delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, holdingSpawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );
      yield* git(cwd, ["branch", "next"]).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );
      // Lists go through a subdirectory while the checkout goes through the root.
      const nested = NodePath.join(cwd, "nested");
      NodeFS.mkdirSync(nested);
      yield* driver.listRefs({ cwd: nested });

      holdBranchRead = true;
      const before = yield* driver.listRefs({ cwd: nested }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* driver.switchRef({ cwd, refName: "next" });
      signalListing = true;
      const after = yield* driver.listRefs({ cwd: nested }).pipe(Effect.forkChild);
      yield* Deferred.await(listing);
      yield* Deferred.succeed(release, undefined);

      assert.equal(
        (yield* Fiber.join(before)).refs.find((ref) => ref.current)?.name,
        initialBranch,
      );
      assert.equal((yield* Fiber.join(after)).refs.find((ref) => ref.current)?.name, "next");
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("finds a Greek branch when the uppercase query prefix ends in sigma", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    yield* initRepoWithCommit(cwd);
    yield* git(cwd, ["branch", "feature/ΟΣΑ"]);
    const driver = yield* GitVcsDriver.GitVcsDriver;
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      const list = yield* driver.listRefs({ cwd, refresh: true, query });
      assert.deepEqual(
        list.refs.map((ref) => ref.name),
        ["feature/ΟΣΑ"],
      );
    }
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("lists external worktrees and branches even within the ref snapshot refresh window", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const path = yield* Path.Path;
    const worktree = path.join(cwd, "another checkout");
    const movedWorktree = path.join(cwd, "moved checkout");
    yield* initRepoWithCommit(cwd);
    yield* git(cwd, ["branch", "feature"]);
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const list = driver.listRefs({ cwd, refresh: true, query: "feature" });
    yield* list;

    yield* git(cwd, ["worktree", "add", worktree, "feature"]);
    assert.equal((yield* list).refs[0]?.worktreePath, worktree);
    yield* git(cwd, ["worktree", "move", worktree, movedWorktree]);
    assert.equal((yield* list).refs[0]?.worktreePath, movedWorktree);
    yield* git(cwd, ["worktree", "remove", movedWorktree]);
    assert.isNull((yield* list).refs[0]?.worktreePath);

    yield* git(cwd, ["worktree", "add", "-b", "new-branch", worktree]);
    const newBranchQuery = { cwd, query: "new-branch" };
    assert.equal(
      (yield* driver.listRefs({ ...newBranchQuery, refresh: true })).refs[0]?.worktreePath,
      worktree,
    );
    assert.equal((yield* driver.listRefs(newBranchQuery)).refs[0]?.worktreePath, worktree);

    yield* git(cwd, ["branch", "made-outside"]);
    const madeOutside = yield* driver.listRefs({ cwd, refresh: true, query: "made-outside" });
    assert.deepStrictEqual(
      madeOutside.refs.map((ref) => [ref.name, ref.worktreePath]),
      [["made-outside", null]],
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect(
  "preserves distinct case-only branch names during a refresh unless refs are case-insensitive",
  () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["config", "core.ignorecase", "false"]);
      yield* git(cwd, ["branch", "Feature"]);
      // Pack Feature so even a case-insensitive host filesystem can hold a distinct loose `feature`.
      yield* git(cwd, ["pack-refs", "--all"]);

      // Populate the snapshot cache before creating `feature` outside Onicode.
      const before = yield* driver.listRefs({ cwd, refresh: true, query: "Feature" });
      assert.deepStrictEqual(
        before.refs.map((ref) => ref.name),
        ["Feature"],
      );

      yield* git(cwd, ["update-ref", "refs/heads/feature", "HEAD"]);
      const sensitive = yield* driver.listRefs({ cwd, refresh: true, query: "feature" });
      assert.deepStrictEqual(
        sensitive.refs.map((ref) => ref.name),
        ["feature", "Feature"],
      );

      // When core.ignorecase is true, a case-only query must not duplicate an existing branch.
      yield* git(cwd, ["config", "core.ignorecase", "true"]);
      const insensitive = yield* driver.listRefs({ cwd, refresh: true, query: "feature" });
      assert.deepStrictEqual(
        insensitive.refs.map((ref) => ref.name),
        ["Feature"],
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("lists a branch being rebased or bisected with its detached worktree", () =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const path = yield* Path.Path;
    const rebasing = path.join(cwd, "rebasing");
    const bisecting = path.join(cwd, "bisecting");
    yield* initRepoWithCommit(cwd);
    yield* git(cwd, ["worktree", "add", "-b", "rebasing", rebasing]);
    yield* git(cwd, ["worktree", "add", "-b", "bisecting", bisecting]);
    // The exec step fails, so the rebase stops with HEAD detached.
    yield* git(rebasing, ["rebase", "--exec", "false", "--root"]).pipe(Effect.ignore);
    yield* git(bisecting, ["commit", "--allow-empty", "-m", "one"]);
    yield* git(bisecting, ["commit", "--allow-empty", "-m", "two"]);
    yield* git(bisecting, ["bisect", "start", "HEAD", "HEAD~2"]);

    const driver = yield* GitVcsDriver.GitVcsDriver;
    // The branch toolbar confirms a claim by reading inside the claimed worktree.
    for (const readCwd of [cwd, rebasing, bisecting]) {
      const refs = yield* driver.listRefs({ cwd: readCwd, refresh: true });
      assert.deepStrictEqual(
        ["rebasing", "bisecting"].map(
          (name) => refs.refs.find((ref) => ref.name === name)?.worktreePath,
        ),
        [rebasing, bisecting],
      );
    }
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("ignores worktree metadata for directories that no longer exist", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const missingWorktreePath = "/missing/deleted-worktree";
      const staleWorktreeSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          const isWorktreeList =
            command.args.includes("worktree") && command.args.includes("--porcelain");
          if (isWorktreeList) {
            return makeSuccessfulHandle(
              `worktree ${missingWorktreePath}\0HEAD deadbeef\0branch refs/heads/stale-worktree\0\0`,
            );
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, staleWorktreeSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      yield* git(cwd, ["branch", "stale-worktree"]).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );

      const refs = yield* driver.listRefs({ cwd, refresh: true });

      assert.equal(refs.refs.find((ref) => ref.name === "stale-worktree")?.worktreePath, null);
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("lists only current working tree roots of the requested repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* makeTmpDir());
      const checkout = path.join(root, "checkout");
      const metadata = path.join(root, "metadata");
      const bare = path.join(root, "bare");
      const missing = path.join(root, "missing");
      const prunable = path.join(root, "prunable");
      const unrelated = path.join(root, "unrelated");
      const subdirectory = path.join(checkout, "subdirectory");
      const replaced = path.join(root, "replaced");
      const adminDir = path.join(metadata, "worktrees", "linked");
      for (const folder of [checkout, bare, prunable, unrelated, subdirectory, replaced]) {
        yield* fs.makeDirectory(folder);
      }
      yield* fs.makeDirectory(adminDir, { recursive: true });
      yield* fs.writeFileString(path.join(adminDir, "gitdir"), `${path.join(checkout, ".git")}\n`);

      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("expected a standard Git command");
        }
        if (command.args.includes("worktree")) {
          return Effect.succeed(
            makeSuccessfulHandle(
              [
                `worktree ${bare}\0bare`,
                `worktree ${metadata}\0HEAD deadbeef`,
                `worktree ${missing}\0locked`,
                `worktree ${prunable}\0prunable reason`,
                `worktree ${unrelated}\0HEAD deadbeef`,
                `worktree ${subdirectory}\0HEAD deadbeef`,
                `worktree ${replaced}\0HEAD deadbeef\0locked`,
                `worktree ${checkout}\0detached`,
              ].join("\0\0") + "\0\0",
            ),
          );
        }
        if (command.args.includes("--show-toplevel")) {
          const cwd = command.options.cwd;
          const worktreeRoot = cwd === subdirectory ? checkout : cwd;
          const insideMetadata = cwd === metadata;
          const commonDir = cwd === unrelated ? unrelated : metadata;
          return Effect.succeed(
            makeSuccessfulHandle(
              `${insideMetadata}\ntrue\n${worktreeRoot}\n${commonDir}\n${adminDir}\n`,
            ),
          );
        }
        if (command.args.includes("--git-common-dir")) {
          return Effect.succeed(makeSuccessfulHandle(`${metadata}\n`));
        }
        return Effect.die("unexpected Git command");
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(yield* driver.listWorktreePaths(checkout), [checkout]);
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || !gitAtLeast(36))(
  "validates linked worktrees with newlines in their paths",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const linked = path.join(yield* makeTmpDir(), "linked\ncheckout");
      yield* git(cwd, ["worktree", "add", "--detach", linked]);
      assert.deepEqual(yield* driver.listWorktreePaths(cwd), [cwd, linked]);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("reads worktrees from git that rejects worktree list -z", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Git before 2.36 has no `worktree list -z` and exits with a usage error.
      const oldGitSpawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            return yield* Effect.die("expected a standard Git command");
          }
          if (command.args.includes("worktree") && command.args.includes("-z")) {
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(129)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(129),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.encodeText(Stream.make("error: unknown switch `z'")),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }
          return yield* delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, oldGitSpawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, driver));
      const worktreePath = NodeFS.realpathSync.native(yield* makeTmpDir());
      yield* git(cwd, ["worktree", "add", "-b", "feature/old-git", worktreePath]).pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      );

      const refs = yield* driver.listRefs({ cwd, refresh: true });
      const listedPath = refs.refs.find((ref) => ref.name === "feature/old-git")?.worktreePath;
      assert.equal(listedPath && NodeFS.realpathSync.native(listedPath), worktreePath);

      const paths = yield* driver.listWorktreePaths(cwd);
      assert.include(
        paths.map((listed) => NodeFS.realpathSync.native(listed)),
        worktreePath,
      );
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("lists worktrees when git worktree list output exceeds 1 MB", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const root = yield* makeTmpDir("git-worktrees-large-list-");
      const metadata = pathService.join(root, "metadata");
      const checkout = pathService.join(root, "checkout");
      const adminDir = pathService.join(metadata, "worktrees", "checkout");
      yield* fileSystem.makeDirectory(adminDir, { recursive: true });
      yield* fileSystem.makeDirectory(checkout, { recursive: true });
      yield* fileSystem.writeFileString(
        pathService.join(adminDir, "gitdir"),
        `${pathService.join(checkout, ".git")}\n`,
      );
      const paddingEntry = `worktree ${pathService.join(root, "p".repeat(200))}\0prunable gitdir file points to non-existent location`;
      const largeList = `${Array.from({ length: 5_000 }, () => paddingEntry).join("\0\0")}\0\0worktree ${checkout}\0detached\0\0`;
      assert.isAbove(Buffer.byteLength(largeList), 1_000_000);
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("expected a standard Git command");
        }
        if (command.args.includes("worktree")) {
          return Effect.succeed(makeSuccessfulHandle(largeList));
        }
        if (command.args.includes("--show-toplevel")) {
          return Effect.succeed(
            makeSuccessfulHandle(`false\ntrue\n${checkout}\n${metadata}\n${adminDir}\n`),
          );
        }
        if (command.args.includes("--git-common-dir")) {
          return Effect.succeed(makeSuccessfulHandle(`${metadata}\n`));
        }
        return Effect.die("unexpected Git command");
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(yield* driver.listWorktreePaths(checkout), [checkout]);
    }),
  ).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.each([
  {
    name: "HTTPS credentials",
    stderr: "fatal: Authentication failed for",
    expected: "could not authenticate",
  },
  {
    name: "SSH credentials",
    stderr: "git@example.com: Permission denied (publickey).",
    expected: "could not authenticate",
  },
  {
    name: "disabled prompts",
    stderr: "fatal: could not read Username: terminal prompts disabled",
    expected: "could not authenticate",
  },
  {
    name: "DNS failure",
    stderr: "fatal: Could not resolve host: example.com",
    expected: "could not reach the remote",
  },
  {
    name: "connection failure",
    stderr: "ssh: connect to host example.com port 22: Connection refused",
    expected: "could not reach the remote",
  },
  {
    name: "missing remote",
    stderr: "remote: Repository not found.",
    expected: "could not access the remote repository",
  },
  {
    name: "invalid remote",
    stderr: "fatal: remote does not appear to be a git repository",
    expected: "could not access the remote repository",
  },
  {
    name: "reference lock",
    stderr: "error: cannot lock ref 'refs/remotes/origin/main': is at abc but expected def",
    expected: "could not update a local reference",
    attempts: 2,
  },
  {
    name: "lock file",
    stderr: "fatal: Unable to create '/repo/.git/FETCH_HEAD.lock': File exists.",
    expected: "could not update a local reference",
    attempts: 2,
  },
  {
    name: "reference race on Git 2.53",
    stderr: "error: fetching ref refs/remotes/origin/main failed: incorrect old value provided",
    expected: "could not update a local reference",
    attempts: 2,
  },
  {
    name: "held reference lock on Git 2.53",
    stderr: "error: fetching ref refs/remotes/origin/main failed: reference already exists",
    expected: "could not update a local reference",
    attempts: 2,
  },
  {
    name: "broken local ref",
    stderr: "fatal: bad object refs/remotes/origin/dev 2",
    expected: "broken local ref",
  },
  {
    name: "unrelated remote chatter",
    stderr:
      "remote: Help: authentication failed, connection refused, cannot lock ref\nremote: unrelated service error",
    expected: "git fetch origin failed",
  },
  {
    name: "HTTPS DNS failure",
    stderr:
      "fatal: unable to access 'https://example.com/repo.git/': Could not resolve host: example.com",
    expected: "could not reach the remote",
  },
  {
    name: "unknown failure",
    stderr: "fatal: unexpected remote failure",
    expected: "git fetch origin failed",
  },
] as const)("reports $name during fetch without retaining remote output", (scenario) =>
  Effect.gen(function* () {
    const secret = "secret-fetch-token";
    const stderr = `${scenario.stderr}\nhttps://user:${secret}@example.com/private?token=${secret}`;
    const attempts = yield* Ref.make(0);
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (command.args[0] !== "fetch") return makeNonRepositoryHandle();
        assert.deepEqual(command.args, ["fetch", "--quiet", "--", "origin"]);
        assert.equal(command.options.env?.LANGUAGE, "C");
        assert.equal(command.options.env?.GIT_TERMINAL_PROMPT, "0");
        yield* Ref.update(attempts, (count) => count + 1);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(128) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.make(secret)),
          stderr: Stream.encodeText(Stream.make(stderr)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    const error = yield* driver.fetchRemote({ cwd, remoteName: "origin" }).pipe(Effect.flip);
    assert.include(error.detail, scenario.expected);
    assert.equal(error.exitCode, 128);
    assert.equal(error.stderrLength, stderr.length);
    assert.equal(error.stdoutLength, secret.length);
    assert.notInclude(error.message, secret);
    assert.notInclude(yield* encodeGitCommandError(error), secret);
    assert.notProperty(error, "stderr");
    assert.notProperty(error, "args");
    assert.equal(yield* Ref.get(attempts), "attempts" in scenario ? scenario.attempts : 1);
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("retries a fetch that lost a ref update to another Git process", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const envs: Array<string> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (command.args[0] !== "fetch") return makeNonRepositoryHandle();
        const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1);
        envs.push(gitConfigKeys(command.options.env));
        if (attempt > 1) return makeSuccessfulHandle("");
        return ChildProcessSpawner.makeHandle({
          ...makeNonRepositoryHandle(),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          stderr: Stream.encodeText(
            Stream.make(
              "error: fetching ref refs/remotes/origin/main failed: incorrect old value provided",
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "main" });
    assert.equal(yield* Ref.get(attempts), 2);
    // The one rerun may reach a slow but live remote, so it must not keep the low-speed abort.
    assert.match(envs[0]!, /http\.lowSpeedLimit/i);
    assert.match(envs[0]!, /http\.lowSpeedTime/i);
    assert.notMatch(envs[1]!, /http\.lowSpeed/i);
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("bounds a worktree base fetch that stalls on a dead HTTPS socket", () =>
  Effect.gen(function* () {
    const fetches: Array<{ args: readonly unknown[]; env: Record<string, unknown> }> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (!command.args.includes("fetch")) return makeNonRepositoryHandle();
        fetches.push({ args: command.args, env: { ...command.options.env } });
        return makeSuccessfulHandle("");
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    yield* driver.fetchRemote({ cwd, remoteName: "origin", refName: "main" });
    assert.lengthOf(fetches, 1);
    // Without a low-speed limit, curl waits on a stalled socket until the 5-minute command timeout.
    const settings = [...fetches[0]!.args, ...Object.values(fetches[0]!.env)]
      .map(String)
      .join("\n");
    assert.match(settings, /http\.lowSpeedLimit/i);
    assert.match(settings, /http\.lowSpeedTime/i);
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("retries a worktree base fetch once after a transient network stall", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const retried = yield* Deferred.make<string>();
    const finished = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (!command.args.includes("fetch")) return makeNonRepositoryHandle();
        const attempt = yield* Ref.updateAndGet(attempts, (count) => count + 1);
        if (attempt > 1) {
          return ChildProcessSpawner.makeHandle({
            ...makeSuccessfulHandle(""),
            exitCode: Deferred.succeed(retried, gitConfigKeys(command.options.env)).pipe(
              Effect.andThen(Deferred.await(finished)),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
          });
        }
        return ChildProcessSpawner.makeHandle({
          ...makeNonRepositoryHandle(),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
          stderr: Stream.encodeText(
            Stream.make(
              "error: RPC failed; curl 28 Operation too slow. Less than 1000 bytes/sec transferred the last 30 seconds\nfatal: expected flush after ref listing",
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    const fetching = yield* driver
      .fetchRemote({ cwd, remoteName: "origin", refName: "main" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    // The rerun may be reaching a slow but live remote: no low-speed abort, the whole timeout.
    assert.notMatch(yield* Deferred.await(retried), /http\.lowSpeed/i);
    yield* TestClock.adjust("299 seconds");
    assert.isUndefined(fetching.pollUnsafe());
    yield* Deferred.succeed(finished, undefined);
    yield* Fiber.join(fetching);
    assert.equal(yield* Ref.get(attempts), 2);
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect.each([
  {
    name: "machine Git configuration",
    trustedConfig: [
      "system",
      "core.sshcommand",
      "global",
      'core.sshcommand\nowner-ssh -F "owner config"',
      "global",
      "ssh.variant\nssh",
    ],
    legacy: "legacy-ssh",
    expected: ['owner-ssh -F "owner config"', "ssh"],
  },
  {
    name: "inherited SSH overrides",
    trustedConfig: ["command", "core.sshcommand", "command", "ssh.variant"],
    inherited: ["environment-ssh", "ssh"],
    expected: ["environment-ssh", "ssh"],
  },
  {
    name: "legacy SSH executable path",
    trustedConfig: [],
    legacy: "ssh directory/client",
    expected: ["'ssh directory/client'", "auto"],
  },
  {
    name: "built-in SSH defaults",
    trustedConfig: [],
    expected: ["ssh", "auto"],
  },
  {
    name: "a selected valueless SSH setting",
    trustedConfig: ["global", "core.sshcommand\nconfigured-ssh", "command", "core.sshcommand"],
    expected: null,
  },
])("uses $name for background fetch and remote HEAD refresh", (scenario) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", "ssh://example.invalid/repository"]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["branch", "--set-upstream-to", `origin/${initialBranch}`]);

      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const networkCommands: Array<ChildProcess.StandardCommand> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          if (command.args.includes("--show-scope")) {
            const config = [
              ...scenario.trustedConfig,
              "local",
              "core.sshcommand\nlocal-ssh",
              "worktree",
              "ssh.variant\nplink",
              "",
            ].join("\0");
            return Effect.succeed(makeSuccessfulHandle(config));
          }
          if (command.args.includes("ls-remote")) {
            networkCommands.push(command);
            return Effect.succeed(makeSuccessfulHandle(""));
          }
          if (command.args.includes("fetch")) {
            networkCommands.push(command);
            return Effect.succeed(makeSuccessfulHandle(""));
          }
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const hostEnv = yield* HostProcess.Environment;
      yield* Effect.gen(function* () {
        yield* driver.statusDetailsRemote(cwd);
        yield* driver.fetchRemote({ cwd, remoteName: "origin" });
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...hostEnv,
          GIT_SSH_COMMAND: scenario.inherited?.[0],
          GIT_SSH: scenario.legacy,
          GIT_SSH_VARIANT: scenario.inherited?.[1],
        }),
      );

      assert.deepEqual(
        networkCommands.map((command) =>
          command.args.includes("ls-remote") ? "ls-remote" : "fetch",
        ),
        scenario.expected === null
          ? ["fetch", "ls-remote"]
          : ["fetch", "ls-remote", "fetch", "ls-remote"],
      );
      if (scenario.expected !== null) {
        for (const command of networkCommands.slice(0, 2)) {
          assert.equal(command.options.env?.GIT_SSH_COMMAND, scenario.expected[0]);
          assert.equal(command.options.env?.GIT_SSH_VARIANT, scenario.expected[1]);
        }
      }
      for (const command of networkCommands.slice(-2)) {
        assert.equal(command.options.env?.GIT_SSH_COMMAND, scenario.inherited?.[0]);
        assert.equal(command.options.env?.GIT_SSH_VARIANT, scenario.inherited?.[1]);
      }
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("does not fetch for status when the automatic fetch interval is zero", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fetches: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command) && command.args.includes("fetch")) {
          fetches.push(command.args.map(String));
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(VcsAutomaticFetchInterval, Effect.succeed(Duration.zero)),
      );
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      yield* git(cwd, ["push", "--set-upstream", "origin", initialBranch]);

      yield* driver.statusDetails(cwd);
      const status = yield* driver.statusDetailsRemote(cwd);

      assert.equal(status.upstreamRef, `origin/${initialBranch}`);
      assert.deepStrictEqual(fetches, []);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("lets a worktree checkout that is still working run past five minutes", () =>
  Effect.gen(function* () {
    const checkoutStarted = yield* Deferred.make<void>();
    const checkoutFinished = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (!command.args.includes("worktree") || command.args.includes("-h"))
          return makeSuccessfulHandle("");
        yield* Deferred.succeed(checkoutStarted, undefined);
        return ChildProcessSpawner.makeHandle({
          ...makeSuccessfulHandle(""),
          exitCode: Deferred.await(checkoutFinished).pipe(
            Effect.as(ChildProcessSpawner.ExitCode(0)),
          ),
          stderr: Stream.encodeText(
            Stream.concat(
              Stream.make("Updating files:  40% (49052/122629)\n"),
              Stream.fromEffect(
                Deferred.await(checkoutFinished).pipe(
                  Effect.as("Updating files: 100% (122629/122629), done.\n"),
                ),
              ),
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const path = yield* Path.Path;
    const cwd = yield* makeTmpDir();
    const worktreePath = path.join(cwd, "worktree");

    const creation = yield* driver
      .createWorktree({
        cwd,
        refName: "main",
        newRefName: "onicode/slow-checkout",
        path: worktreePath,
      })
      .pipe(Effect.forkChild);
    yield* Deferred.await(checkoutStarted);
    yield* TestClock.adjust("6 minutes");
    yield* Deferred.succeed(checkoutFinished, undefined);

    const result = yield* Fiber.join(creation);
    assert.equal(result.worktree.path, worktreePath);
    assert.equal(result.worktree.refName, "onicode/slow-checkout");
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

// regression: #18537 the fetch before creating a worktree outgrew the 30s default
it.effect.each(["healthy", "hung"] as const)("bounds a %s remote fetch at five minutes", (fetch) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.succeed(
        ChildProcess.isStandardCommand(command) && command.args[0] === "fetch"
          ? ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle(""),
              exitCode: Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finished)),
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            })
          : makeNonRepositoryHandle(),
      ),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const fetching = yield* driver
      .fetchRemote({ cwd: yield* makeTmpDir(), remoteName: "origin" })
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(started);
    yield* TestClock.adjust("31 seconds");
    if (fetch === "healthy") yield* Deferred.succeed(finished, undefined);
    else {
      yield* TestClock.adjust("268 seconds");
      assert.isUndefined(fetching.pollUnsafe());
      yield* TestClock.adjust("1 second");
    }

    const result = yield* Fiber.join(fetching);
    assert.equal(
      Result.isFailure(result) ? result.failure.detail : "fetched",
      fetch === "healthy" ? "fetched" : "Git command timed out.",
    );
  }).pipe(
    Effect.provide(
      layerServerConfig.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

describe("rejected git refs", () => {
  const remoteUrl = "https://user:token-123@git.example.invalid/org/secret-repo.git";
  const failedPush = `error: failed to push some refs to '${remoteUrl}'`;
  const leakedText = [
    "token-123",
    "secret-repo",
    "git.example.invalid",
    "private-branch",
    "workflow scope",
  ];

  const failWith = (stderr: string) => {
    const spawner = ChildProcessSpawner.make(() => Effect.succeed(makeFailedHandle(stderr)));
    const layer = GitVcsDriver.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provideMerge(
        Layer.merge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
    return Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      return yield* driver
        .execute({
          operation: "GitVcsDriver.test.rejectedRef",
          cwd: "/repo",
          args: ["push", "origin", "HEAD"],
        })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(layer));
  };

  it.effect.each([
    {
      label: "a ref the remote refused",
      stderr: [
        "remote: Unable to determine if workflow can be created; workflow scope may be required.",
        `To ${remoteUrl}`,
        " ! [remote rejected] private-branch -> private-branch (workflow scope may be required.)",
        failedPush,
      ],
      reason: "push_rejected_by_remote" as const,
      detail: "The remote rejected the push.",
    },
    {
      label: "a non-fast-forward push",
      stderr: [
        `To ${remoteUrl}`,
        " ! [rejected]        private-branch -> private-branch (non-fast-forward)",
        failedPush,
      ],
      reason: "push_rejected_non_fast_forward" as const,
      detail: "Pull or rebase",
    },
    {
      label: "a non-fast-forward push with color forced on",
      stderr: [
        `To ${remoteUrl}`,
        " ! [rejected]        private-branch -> private-branch (non-fast-forward)",
        `\u001b[31m${failedPush}`,
        "\u001b[m\u001b[33mhint: Updates were rejected because a pushed branch tip is behind its remote\u001b[m",
      ],
      reason: "push_rejected_non_fast_forward" as const,
      detail: "Pull or rebase",
    },
  ])("names $label without quoting stderr", ({ stderr, reason, detail }) =>
    Effect.gen(function* () {
      const error = yield* failWith(stderr.join("\n"));

      assert.deepInclude(error, { reason });
      assert.include(error.detail, detail);
      for (const text of leakedText) assert.notInclude(error.message, text);
    }),
  );

  // A fetch into a diverged local branch prints the same rejected line, but
  // never "failed to push some refs".
});

it.layer(layerTest)("GitVcsDriver core integration - structured errors", (it) => {
  // regression: #26577 a timed-out git that outlives its timeout holds a process permit
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "kills a timed-out git command that ignores SIGTERM",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const markerPath = pathService.join(yield* makeTmpDir(), "outlived-timeout");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const trapped = yield* Deferred.make<void>();

        const command = yield* driver
          .execute({
            operation: "GitVcsDriver.test.ignoresSigterm",
            cwd,
            args: [
              "-c",
              `alias.hang=!trap '' TERM; echo trapped; sleep 3; touch '${markerPath}'`,
              "hang",
            ],
            progress: {
              onStdoutLine: (line) =>
                line === "trapped" ? Deferred.succeed(trapped, undefined) : Effect.void,
            },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(trapped);
        // The driver's timeout ends a command the same way: by interrupting it.
        yield* Fiber.interrupt(command);

        assert.isFalse(
          yield* fileSystem.exists(markerPath),
          "the timed-out git command kept running until it finished on its own",
        );
      }),
  );

  it.effect("keeps large change sets available for status and commit preparation", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["config", "user.email", "test@test.com"]);
      yield* git(cwd, ["config", "user.name", "Test"]);
      // Selected paths add up to more than Linux's default 2 MiB argument limit.
      const dir = "d".repeat(200);
      yield* fs.makeDirectory(path.join(cwd, dir));
      const files = Array.from(
        { length: 6_000 },
        (_, index) => `${dir}/file-${String(index).padStart(5, "0")}-${"x".repeat(160)}.txt`,
      );
      yield* Effect.forEach(files, (file) => fs.writeFileString(path.join(cwd, file), "before\n"), {
        concurrency: 16,
        discard: true,
      });
      yield* git(cwd, ["add", "."]);
      const unborn = yield* driver.statusDetailsLocal(cwd);
      assert.lengthOf(unborn.workingTree.files, files.length);
      assert.equal(unborn.workingTree.insertions, files.length);
      const initial = yield* driver.commit(cwd, "initial", "");
      assert.match(initial.commitSha, /^[a-f0-9]{40}$/);
      assert.isFalse((yield* driver.statusDetailsLocal(cwd)).hasWorkingTreeChanges);
      yield* Effect.forEach(files, (file) => fs.writeFileString(path.join(cwd, file), "after\n"), {
        concurrency: 16,
        discard: true,
      });
      const status = yield* driver.statusDetailsLocal(cwd);
      assert.isTrue(status.hasWorkingTreeChanges);
      assert.lengthOf(status.workingTree.files, files.length);
      assert.equal(status.workingTree.insertions, files.length);
      assert.equal(status.workingTree.deletions, files.length);
      const context = yield* driver.prepareCommitContext(cwd, undefined, { includePatch: false });
      assert.isNotNull(context);
      assert.isAbove(context!.stagedSummary.length, 1_000_000);
      assert.lengthOf(context!.stagedSummary.split("\n"), files.length);
      const selected = files.slice(1);
      yield* driver.commit(cwd, "selected", "", { stage: { filePaths: selected } });
      assert.equal(yield* git(cwd, ["log", "-1", "--pretty=%s"]), "selected");
      assert.equal(yield* git(cwd, ["status", "--porcelain"]), `M ${files[0]}`);
    }),
  );
  describe("structured errors", () => {
    it.effect("does not retain git arguments or stderr in command failures", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.initRepo({ cwd });

        const secret = "secret-token-value";
        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.redactedFailure",
            cwd,
            args: ["status", `--unknown-option=${secret}`],
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.redactedFailure",
          command: "git",
          argumentCount: 2,
          cwd,
        });
        assert.isNumber(error.exitCode);
        assert.isAbove(error.stderrLength ?? 0, 0);
        assert.notInclude(error.detail, secret);
        assert.notInclude(error.message, secret);
        assert.notProperty(error, "args");
        assert.notProperty(error, "stderr");
        assert.notProperty(error, "reason");
      }),
    );

    it.effect("fails with a GitCommandError when spawn throws", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;

        // Over the OS argument limit, Node's spawn throws E2BIG synchronously.
        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.spawnThrow",
            cwd,
            args: ["status", "x".repeat(4 * 1024 * 1024)],
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.spawnThrow",
          detail: "Failed to spawn Git process.",
        });
      }),
    );

    // regression: #8645 name the cause of a failed git command
    it.effect("names the branch conflict behind a failed worktree add", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "repo");
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        const firstWorktree = pathService.join(parent, "first");
        yield* git(cwd, ["worktree", "add", firstWorktree, "-b", "shared-branch"]);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.worktreeAddConflict",
            cwd,
            args: ["worktree", "add", pathService.join(parent, "second"), "shared-branch"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.worktreeAddConflict",
          reason: "branch_checked_out_in_worktree",
        });
        assert.include(error.message, "(branch_checked_out_in_worktree)");
        assert.notInclude(error.message, firstWorktree);
      }),
    );

    // regression: #8645 name the cause of a failed git command
    it.effect("names a missing repository behind a failed command", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.notARepository",
            cwd,
            args: ["rev-parse", "--abbrev-ref", "HEAD"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, {
          _tag: "GitCommandError",
          operation: "GitVcsDriver.test.notARepository",
          reason: "not_a_repository",
        });
        assert.include(error.message, "(not_a_repository)");
      }),
    );

    it.effect.each([
      { action: "worktree add", detail: "git worktree add failed" },
      { action: "worktree add -b", detail: "git branch failed" },
      { action: "switch", detail: "git checkout failed" },
    ])(
      "reports a missing ref during $action with stable, redacted diagnostics",
      ({ action, detail }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const path = yield* Path.Path;
          const refName = "private/deleted-base";
          const locales: Array<CommandLine.Word | undefined> = [];
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) => {
            if (
              ChildProcess.isStandardCommand(command) &&
              !command.args.includes("-h") &&
              (command.args.includes("worktree") ||
                command.args[0] === "branch" ||
                command.args[0] === "checkout")
            ) {
              locales.push(command.options.env?.LANGUAGE);
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const error =
            action === "switch"
              ? yield* driver.switchRef({ cwd, refName }).pipe(Effect.flip)
              : yield* driver
                  .createWorktree({
                    cwd,
                    refName,
                    ...(action === "worktree add -b" ? { newRefName: "onicode/new-thread" } : {}),
                    path: path.join(cwd, "worktree"),
                  })
                  .pipe(Effect.flip);

          assert.deepInclude(error, { _tag: "GitCommandError", detail, reason: "ref_not_found" });
          assert.include(error.message, `${detail} (ref_not_found)`);
          assert.notInclude(error.message, refName);
          assert.notInclude(yield* encodeGitCommandError(error), refName);
          assert.deepEqual(locales, ["C"]);
          assert.notProperty(error, "stderr");
          assert.notProperty(error, "args");
        }),
    );

    it.effect("reports a folder outside any repository during worktree creation", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const path = yield* Path.Path;
        const locales: Array<CommandLine.Word | undefined> = [];
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command) && command.options.cwd === cwd) {
            locales.push(command.options.env?.LANGUAGE);
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        const error = yield* driver
          .createWorktree({
            cwd,
            refName: "main",
            newRefName: "feature/outside",
            path: path.join(cwd, "worktree"),
          })
          .pipe(Effect.flip);

        assert.equal(error.reason, "not_a_repository");
        // A translated Git's diagnostic would not be recognized.
        assert.isNotEmpty(locales);
        for (const locale of locales) assert.equal(locale, "C");
      }),
    );

    it.effect("explains a non-fast-forward push from a host with a translated Git", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        const other = yield* makeTmpDir("git-other-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "--set-upstream", "origin", initialBranch]);
        yield* git(other, ["clone", "--branch", initialBranch, remote, "."]);
        yield* git(other, [
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=T",
          "commit",
          "--allow-empty",
          "-m",
          "remote",
        ]);
        yield* git(other, ["push", "origin", initialBranch]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "local"]);
        const locales: Array<CommandLine.Word | undefined> = [];
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("push")) {
            locales.push(command.options.env?.LANGUAGE);
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const hostEnv = yield* HostProcess.Environment;

        const error = yield* driver
          .pushCurrentBranch(cwd, null)
          .pipe(
            Effect.provideService(HostProcess.Environment, { ...hostEnv, LANGUAGE: "de" }),
            Effect.flip,
          );

        assert.equal(error.reason, "push_rejected_non_fast_forward");
        assert.isNotEmpty(locales);
        for (const locale of locales) assert.equal(locale, "C");
      }),
    );

    it.effect("lets a slow remote branch checkout finish without blocking config writes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature"]);
        yield* git(cwd, ["fetch", "origin"]);
        const checkoutStarted = yield* Deferred.make<void>();
        const releaseCheckout = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Holds the real checkout open like a slow LFS smudge filter would.
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "checkout") {
              return handle;
            }
            yield* Deferred.succeed(checkoutStarted, undefined);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: Deferred.await(releaseCheckout).pipe(Effect.andThen(handle.exitCode)),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        const switching = yield* driver
          .switchRef({ cwd, refName: "origin/feature" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(checkoutStarted);
        yield* TestClock.adjust("60 seconds");
        yield* driver.createRef({ cwd, refName: "other" });
        yield* Deferred.succeed(releaseCheckout, undefined);

        const result = yield* Fiber.join(switching);
        assert.equal(result.refName, "feature");
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature@{upstream}"]),
          "origin/feature",
        );
      }),
    );

    it.effect(
      "switches a remote ref to its tracking branch when a tag shares the branch name",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", "HEAD:refs/heads/v1.2"]);
          yield* git(cwd, ["fetch", "origin"]);
          yield* git(cwd, ["branch", "--track", "v1.2", "origin/v1.2"]);
          yield* git(cwd, ["tag", "v1.2"]);
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);

          const result = yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
            cwd,
            refName: "origin/v1.2",
          });

          assert.equal(result.refName, "v1.2");
          assert.equal(yield* git(cwd, ["symbolic-ref", "HEAD"]), "refs/heads/v1.2");
        }),
    );

    it.effect.each([
      // Git cannot tell a missing revision from a missing file in these.
      { label: "an argument that may be a path", args: ["log", "-1", "missing"] },
      {
        label: "a pathspec worded like a diagnostic",
        args: ["checkout", "HEAD", "--", "fatal: invalid reference: missing"],
      },
      // The tag exists; it names a tree, which git reports in the same words.
      {
        label: "a worktree from a non-commit",
        args: ["worktree", "add", "tree-worktree", "tree-tag"],
      },
    ])("leaves $label unclassified rather than calling it a missing ref", ({ args }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        if (args.includes("tree-tag")) {
          yield* git(cwd, ["tag", "tree-tag", "HEAD^{tree}"]);
        }

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.ambiguousMissingName",
            cwd,
            args,
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.notProperty(error, "reason");
      }),
    );

    it.effect.each([
      {
        label: "a refused key",
        sshMessage: "git@example.invalid: Permission denied (publickey).",
        expectedReason: "authentication_failed" as const,
        expectedText: "(authentication_failed)",
      },
      {
        label: "a refused key among several methods",
        sshMessage: "git@example.invalid: Permission denied (publickey,password).",
        expectedReason: "authentication_failed" as const,
        expectedText: "(authentication_failed)",
      },
      {
        label: "a refused keyboard-interactive attempt",
        sshMessage: "git@example.invalid: Permission denied (keyboard-interactive).",
        expectedReason: "authentication_failed" as const,
        expectedText: "(authentication_failed)",
      },
      {
        label: "a rejected password",
        sshMessage: "Permission denied, please try again.",
        expectedReason: "authentication_failed" as const,
        expectedText: "(authentication_failed)",
      },
      {
        label: "an untrusted host key",
        sshMessage: "Host key verification failed.",
        expectedReason: "host_key_unverified" as const,
        expectedText: "(host_key_unverified)",
      },
    ])(
      "names $label rather than an unreachable remote",
      ({ sshMessage, expectedReason, expectedText }) =>
        Effect.gen(function* () {
          const parent = yield* makeTmpDir();
          const pathService = yield* Path.Path;
          const cwd = pathService.join(parent, "repo");
          const fileSystem = yield* FileSystem.FileSystem;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* fileSystem.makeDirectory(cwd);
          yield* initRepoWithCommit(cwd);
          yield* git(cwd, ["remote", "add", "origin", "git@example.invalid:owner/repo.git"]);
          const fakeSsh = pathService.join(parent, "fake-ssh");
          yield* writeTextFile(
            parent,
            "fake-ssh",
            `#!/bin/sh\necho "${sshMessage}" >&2\nexit 255\n`,
          );
          yield* fileSystem.chmod(fakeSsh, 0o755);

          const error = yield* driver
            .execute({
              operation: "GitVcsDriver.test.sshRefusal",
              cwd,
              args: ["fetch", "origin"],
              // Git runs GIT_SSH_COMMAND through sh, which reads Windows backslashes as escapes.
              env: { LC_ALL: "C", GIT_SSH_COMMAND: fakeSsh.replaceAll("\\", "/") },
            })
            .pipe(Effect.flip);

          assert.deepInclude(error, { reason: expectedReason });
          assert.include(error.message, expectedText);
        }),
    );

    it.effect("does not read a filesystem permission error as an ssh refusal", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "repo");
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* fileSystem.makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["remote", "add", "origin", "git@example.invalid:owner/repo.git"]);
        const fakeSsh = pathService.join(parent, "fake-ssh");
        yield* writeTextFile(
          parent,
          "fake-ssh",
          '#!/bin/sh\necho "fatal: cannot open backup file: Permission denied (os error 13)" >&2\nexit 255\n',
        );
        yield* fileSystem.chmod(fakeSsh, 0o755);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.osPermission",
            cwd,
            args: ["fetch", "origin"],
            env: { LC_ALL: "C", GIT_SSH_COMMAND: fakeSsh.replaceAll("\\", "/") },
          })
          .pipe(Effect.flip);

        assert.notInclude(error.message, "(authentication_failed)");
      }),
    );

    it.effect("reads a hook-declined push from git's rejection line, not the hook's output", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const remote = pathService.join(parent, "origin.git");
        const cwd = pathService.join(parent, "work");
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* fileSystem.makeDirectory(cwd);
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["init", "--bare", remote]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        const preReceive = pathService.join(remote, "hooks", "pre-receive");
        yield* writeTextFile(
          remote,
          "hooks/pre-receive",
          '#!/bin/sh\necho "authentication failed" >&2\necho "Permission denied (publickey)." >&2\necho "Host key verification failed." >&2\nexit 1\n',
        );
        yield* fileSystem.chmod(preReceive, 0o755);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.remoteHookOutput",
            cwd,
            args: ["push", "origin", "HEAD"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.deepInclude(error, { reason: "push_rejected_by_remote" });
        assert.notInclude(error.message, "(authentication_failed)");
      }),
    );

    it.effect("leaves a tag collision unclassified rather than calling it a path", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["tag", "v1"]);

        const error = yield* driver
          .execute({
            operation: "GitVcsDriver.test.tagCollision",
            cwd,
            args: ["tag", "v1"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);

        assert.notProperty(error, "reason");
        assert.notInclude(error.message, "(path_already_exists)");
      }),
    );

    it.effect("keeps line callbacks flowing past the output cap when asked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const lines: Array<string> = [];
        const result = yield* driver.execute({
          operation: "GitVcsDriver.test.callbacksPastCap",
          cwd,
          args: [
            "-c",
            'alias.spew=!for i in $(seq 1 128); do printf "é%03d\\n" $i >&2; done; echo fatal: last line >&2',
            "spew",
          ],
          maxOutputBytes: 512,
          appendTruncationMarker: true,
          keepLineCallbacksAfterTruncation: true,
          progress: { onStderrLine: (line) => Effect.sync(() => void lines.push(line)) },
        });

        assert.isTrue(result.stderrTruncated);
        assert.isAtMost(result.stderr.length, 600);
        assert.equal(lines.length, 129);
        assert.equal(lines[0], "é001");
        assert.equal(lines[127], "é128");
        assert.equal(lines.at(-1), "fatal: last line");
        assert.isFalse(lines.some((line) => line.includes("\uFFFD")));
      }),
    );

    it.effect("recovers a structurally identified missing cwd as a non-repository", () =>
      Effect.gen(function* () {
        const parent = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        const cwd = pathService.join(parent, "missing");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const [localStatus, remoteStatus, refs] = yield* Effect.all([
          driver.statusDetails(cwd),
          driver.statusDetailsRemote(cwd, { refreshUpstream: false }),
          driver.listRefs({ cwd }),
        ]);

        assert.equal(localStatus.isRepo, false);
        assert.equal(remoteStatus.isRepo, false);
        assert.equal(refs.isRepo, false);
        assert.deepStrictEqual(refs.refs, []);
      }),
    );

    it.effect("treats a worktree whose gitdir is gone as a non-repository", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, ".git", `gitdir: ${pathService.join(cwd, "gone")}\n`);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const [localStatus, refs] = yield* Effect.all([
          driver.statusDetails(cwd),
          driver.listRefs({ cwd }),
        ]);

        assert.equal(localStatus.isRepo, false);
        assert.equal(refs.isRepo, false);
      }),
    );
  });
});
