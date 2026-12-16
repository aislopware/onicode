// oxlint-disable effecttsgo/node-builtin-import -- realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@onicode/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import { afterAll, vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner, CommandLine } from "effect/process";
import {
  GitCommandError,
  ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
} from "@onicode/contracts";
import { symlinksSupported } from "@onicode/shared/testing/symlinks";
import {
  isNonRepositoryGitStderr,
  makeGitVcsDriverCore,
  splitNullSeparatedGitStdoutPaths,
} from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as NetworkLinks from "../workspace/networkLinks.ts";
import {
  layerServerConfig,
  layerTest,
  makeNonRepositoryHandle,
  makeSuccessfulHandle,
  makeTmpDir,
  writeTextFile,
  makeReviewDiffFileContentsInput,
  git,
  gitWithStdin,
  withGitFileProtocol,
  initRepoWithCommit,
  cleanupRepoTemplate,
} from "./GitVcsDriverCore.testkit.ts";

vi.mock("../workspace/networkLinks.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof NetworkLinks>();
  return { ...actual, networkPathReachedBy: vi.fn(actual.networkPathReachedBy) };
});

afterAll(cleanupRepoTemplate);

describe("isNonRepositoryGitStderr", () => {
  it.each([
    "fatal: not a git repository (or any of the parent directories): .git",
    "fatal: not a git repository: /missing-git-directory",
    // Git 2.56+ wording for a `.git` gitfile that points at a missing directory.
    "fatal: gitfile does not point to a valid repository: /tmp/worktrees/feature/.git",
    "FATAL: GITFILE DOES NOT POINT TO A VALID REPOSITORY: /tmp/x/.git",
  ])("classifies %j as a non-repository", (stderr) => {
    assert.isTrue(isNonRepositoryGitStderr(stderr));
  });
});

it.effect("runs background Git in its own lane so user commands never queue behind it", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const backgroundStarts = yield* Queue.unbounded<void>();
    let backgroundRunning = 0;
    let backgroundPeak = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "background") {
          return ChildProcessSpawner.makeHandle(makeSuccessfulHandle("ok"));
        }
        backgroundPeak = Math.max(backgroundPeak, ++backgroundRunning);
        yield* Queue.offer(backgroundStarts, undefined);
        return ChildProcessSpawner.makeHandle({
          ...makeSuccessfulHandle("ok"),
          exitCode: Deferred.await(gate).pipe(
            Effect.tap(() => Effect.sync(() => void backgroundRunning--)),
            Effect.as(ChildProcessSpawner.ExitCode(0)),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(layerServerConfig),
    );
    const run = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test.gitLane", cwd: "/repo", args: [...args] });
    const background = yield* Effect.forEach(
      Array.from({ length: 12 }),
      () => run(["background"]),
      { concurrency: "unbounded" },
    ).pipe(Effect.provideService(GitVcsDriver.BackgroundGitWork, true), Effect.forkChild);
    yield* Effect.replicateEffect(Queue.take(backgroundStarts), 2);

    // User commands finish while the background lane is full and stuck.
    const foreground = yield* Effect.forEach(Array.from({ length: 4 }), () => run(["foreground"]), {
      concurrency: "unbounded",
    });
    assert.equal(foreground.length, 4);
    yield* Deferred.succeed(gate, undefined);
    assert.equal((yield* Fiber.join(background)).length, 12);
    assert.equal(backgroundPeak, 2);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

describe("Git output collection", () => {
  // Git writes in arbitrary chunk sizes; one byte per chunk splits every
  // multibyte character across reads.
  const byteChunks = (text: string | Uint8Array) =>
    Stream.fromIterable(
      Array.from(typeof text === "string" ? new TextEncoder().encode(text) : text, (byte) =>
        Uint8Array.of(byte),
      ),
    );
  const makeDriver = (output: { stdout?: string | Uint8Array; stderr?: string }) =>
    makeGitVcsDriverCore().pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle(""),
              stdout: byteChunks(output.stdout ?? ""),
              stderr: byteChunks(output.stderr ?? ""),
            }),
          ),
        ),
      ),
    );

  it.effect("returns the same split UTF-8 and NUL output with and without line callbacks", () =>
    Effect.gen(function* () {
      const stdout = "\uFEFFa\\b\0雪\nlast ";
      const stderr = "\uFEFFReceiving é\r\nUpdating 雪\rdone";
      const driver = yield* makeDriver({ stdout, stderr });
      const input = { operation: "test.chunkedGitOutput", cwd: "/repo", args: ["status"] };
      const expected = {
        exitCode: 0,
        stdout,
        stderr,
        stdoutTruncated: false,
        stderrTruncated: false,
      };

      assert.deepEqual(yield* driver.execute(input), expected);

      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      const withCallbacks = yield* driver.execute({
        ...input,
        progress: {
          onStdoutLine: (line) => Effect.sync(() => void stdoutLines.push(line)),
          onStderrLine: (line) => Effect.sync(() => void stderrLines.push(line)),
        },
      });
      assert.deepEqual(withCallbacks, expected);
      assert.deepEqual(stdoutLines, ["\uFEFFa\\b\0雪", "last "]);
      assert.deepEqual(stderrLines, ["\uFEFFReceiving é", "Updating 雪", "done"]);

      const keptStdoutLines: string[] = [];
      const keptStderrLines: string[] = [];
      yield* driver.execute({
        ...input,
        maxOutputBytes: 4,
        appendTruncationMarker: true,
        keepLineCallbacksAfterTruncation: true,
        progress: {
          onStdoutLine: (line) => Effect.sync(() => void keptStdoutLines.push(line)),
          onStderrLine: (line) => Effect.sync(() => void keptStderrLines.push(line)),
        },
      });
      assert.deepEqual(keptStdoutLines, stdoutLines);
      assert.deepEqual(keptStderrLines, stderrLines);
    }).pipe(
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("guesses the legacy encoding of each NUL-separated path on its own", () =>
    Effect.gen(function* () {
      // GBK `简体中文说明.txt` and CP949 `한국어 설명.txt`, as `git ... -z` lists them.
      const stdout = Buffer.from(
        "bcf2cce5d6d0cec4cbb5c3f72e74787400c7d1b1b9beee20bcb3b8ed2e74787400",
        "hex",
      );
      const driver = yield* makeDriver({ stdout });
      const result = yield* driver.execute({
        operation: "test.legacyPaths",
        cwd: "/repo",
        args: ["ls-files", "-z"],
      });
      assert.equal(result.stdout, "简体中文说明.txt\0한국어 설명.txt\0");
    }).pipe(
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("caps output without line callbacks", () =>
    Effect.gen(function* () {
      const driver = yield* makeDriver({ stderr: "é雪\rdone" });
      const input = {
        operation: "test.cappedGitOutput",
        cwd: "/repo",
        args: ["status"],
        maxOutputBytes: 3,
      };

      const truncated = yield* driver.execute({ ...input, appendTruncationMarker: true });
      assert.equal(truncated.stderr, "é\uFFFD");
      assert.isTrue(truncated.stderrTruncated);

      const error = yield* driver.execute(input).pipe(Effect.flip);
      assert.equal(error.outputLength, 4);
      assert.include(error.detail, "exceeded 3 bytes");
    }).pipe(
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("ends Git output past the cap inside an uninterruptible caller", () =>
    Effect.gen(function* () {
      const driver = yield* makeGitVcsDriverCore();
      const cwd = yield* makeTmpDir();
      const run = (args: ReadonlyArray<string>, options: Partial<GitVcsDriver.ExecuteGitInput>) =>
        driver.execute({
          operation: "test.outputPastCap",
          cwd,
          args,
          timeoutMs: null,
          ...options,
        });
      yield* run(["init", "-q"], {});
      const blob = (yield* run(["hash-object", "-w", "--stdin"], {
        stdin: "x".repeat(4 * 1024 * 1024),
      })).stdout.trim();
      const readBlob = (appendTruncationMarker: boolean) =>
        run(["cat-file", "blob", blob], { maxOutputBytes: 1000, appendTruncationMarker }).pipe(
          Effect.uninterruptible,
        );

      const truncated = yield* readBlob(true);
      assert.equal(truncated.stdout.length, 1000);
      assert.isTrue(truncated.stdoutTruncated);

      const error = yield* readBlob(false).pipe(Effect.flip);
      assert.include(error.detail, "exceeded 1000 bytes");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerServerConfig.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});

it.layer(layerTest)("GitVcsDriver core integration - review diff previews", (it) => {
  describe("review diff previews", () => {
    it.effect("diffs a root commit against the empty tree but rejects a shallow boundary", () =>
      Effect.gen(function* () {
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(upstream);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // Git for Windows rejects the null device as a path, so use an empty file.
        const emptyDir = yield* makeTmpDir("git-vcs-driver-empty-");
        yield* writeTextFile(emptyDir, "empty", "");
        const emptyFile = NodePath.join(emptyDir, "empty");
        const emptyTree = yield* git(upstream, ["hash-object", "-t", "tree", emptyFile]);
        const root = yield* git(upstream, ["rev-parse", "HEAD"]);
        const rootSource = (yield* driver.getReviewDiffPreview({ cwd: upstream, commitSha: root }))
          .sources[0]!;
        assert.equal(rootSource.baseRef, emptyTree);
        assert.include(rootSource.diff, "+# test");
        const rootMetadata = (yield* driver.getReviewDiffPreview({
          cwd: upstream,
          commitSha: root,
          metadataOnly: true,
        })).sources[0]!;
        assert.deepStrictEqual(rootMetadata.files, rootSource.files);
        assert.isTrue(rootMetadata.patchesDeferred);
        assert.isEmpty(rootMetadata.diff);
        const blob = yield* git(upstream, ["rev-parse", "HEAD:README.md"]);
        for (const commitSha of [blob, "0".repeat(40)]) {
          const error = yield* driver
            .getReviewDiffPreview({ cwd: upstream, commitSha })
            .pipe(Effect.flip);
          assert.include(error.detail, "no longer available");
        }

        yield* writeTextFile(upstream, "README.md", "# boundary\n");
        yield* git(upstream, ["commit", "-am", "boundary"]);
        const sha = yield* git(upstream, ["rev-parse", "HEAD"]);
        const cwd = yield* makeTmpDir();
        yield* git(upstream, ["clone", "--depth=1", NodeURL.pathToFileURL(upstream).href, cwd], {
          GIT_CONFIG_GLOBAL: emptyFile,
          GIT_CONFIG_NOSYSTEM: "1",
        });
        assert.equal(yield* git(cwd, ["rev-parse", "--is-shallow-repository"]), "true");
        for (const request of [
          driver.getReviewDiffPreview({ cwd, commitSha: sha }),
          driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              sourceKind: "commit",
              changeType: "new",
              headRef: sha,
              baseRef: emptyTree,
            }),
          ),
        ]) {
          const error = yield* Effect.asVoid<unknown, GitCommandError, never>(request).pipe(
            Effect.flip,
          );
          assert.include(error.detail, "parent");
        }
      }),
    );

    it.effect("lists the branch's commits newest first, at most 100, and flags the rest", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/commits"]);
        const parent = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* gitWithStdin(
          cwd,
          ["fast-import", "--quiet"],
          Array.from({ length: 102 }, (_, index) => {
            const message = `feature ${index}`;
            return [
              "commit refs/heads/feature/commits",
              `committer Test <test@test.com> ${1_700_000_000 + index} +0000`,
              `data ${Buffer.byteLength(message)}`,
              message,
              ...(index === 0 ? [`from ${parent}`] : []),
              "",
            ].join("\n");
          }).join(""),
        );

        const result = yield* driver.getReviewBranchCommits({ cwd, baseRef: initialBranch });
        assert.strictEqual(result.truncated, true);
        assert.strictEqual(result.commits.length, 100);
        assert.strictEqual(result.commits[0]?.sha, yield* git(cwd, ["rev-parse", "HEAD"]));
        assert.deepStrictEqual(
          [result.commits[0]?.subject, result.commits[99]?.subject],
          ["feature 101", "feature 2"],
        );
      }),
    );

    it.effect("keeps selected commit subjects equal to the branch list", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/emoji-subject"]);
        const shas: Array<string> = [];
        for (const args of [
          ["commit", "--allow-empty", "-m", `${"a".repeat(299)}😀 tail`],
          ["commit", "--allow-empty", "--cleanup=verbatim", "-m", "\n\nAdd widget\n\nBody"],
          ["commit", "--allow-empty", "-m", "Line one\nline two\n\nBody"],
        ]) {
          yield* git(cwd, args);
          shas.unshift(yield* git(cwd, ["rev-parse", "HEAD"]));
        }

        const branch = yield* driver.getReviewBranchCommits({ cwd, baseRef: initialBranch });
        const previewSubjects = yield* Effect.forEach(shas, (commitSha) =>
          driver
            .getReviewDiffPreview({ cwd, commitSha })
            .pipe(
              Effect.map(
                (preview) =>
                  preview.sources.find((candidate) => candidate.kind === "commit")?.commitSubject,
              ),
            ),
        );
        const expected = ["Line one line two", "Add widget", "a".repeat(299)];
        assert.deepStrictEqual(
          [branch.commits.map((commit) => commit.subject), previewSubjects],
          [expected, expected],
        );
      }),
    );

    it.effect("cuts a long commit subject before a flag that straddles the limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/flag-subject"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", `${"a".repeat(298)}🇺🇸 tail`]);

        const result = yield* driver.getReviewBranchCommits({ cwd, baseRef: initialBranch });
        assert.strictEqual(result.commits[0]?.subject, "a".repeat(298));
      }),
    );

    it.effect("reads commit subjects as UTF-8 whatever the log output encoding", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/latin1-log"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "café"]);
        yield* git(cwd, ["config", "i18n.logOutputEncoding", "ISO-8859-1"]);

        const result = yield* driver.getReviewBranchCommits({ cwd, baseRef: initialBranch });
        assert.strictEqual(result.commits[0]?.subject, "café");
      }),
    );

    it.effect("previews one selected commit, a merge against its first parent", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/merge-preview"]);
        yield* git(cwd, ["checkout", "-b", "feature/side"]);
        yield* writeTextFile(cwd, "README.md", "# side commit\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* git(cwd, ["commit", "-m", "side change"]);
        yield* git(cwd, ["checkout", "feature/merge-preview"]);
        yield* writeTextFile(cwd, "feature.txt", "feature commit\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature change"]);
        const firstParent = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["merge", "--no-ff", "--no-edit", "feature/side"]);
        const mergeSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["checkout", "-b", "feature/elsewhere", initialBranch]);
        yield* writeTextFile(cwd, "elsewhere.txt", "elsewhere\n");
        yield* git(cwd, ["add", "elsewhere.txt"]);
        yield* git(cwd, ["commit", "-m", "elsewhere change"]);
        const elsewhereSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["checkout", "feature/merge-preview"]);
        yield* writeTextFile(cwd, "README.md", "# dirty tree\n");

        const elsewhere = yield* driver.getReviewDiffPreview({ cwd, commitSha: elsewhereSha });
        assert.deepStrictEqual(
          elsewhere.sources
            .find((candidate) => candidate.kind === "commit")
            ?.files?.map((file) => file.path),
          ["elsewhere.txt"],
        );

        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          commitSha: mergeSha,
        });
        const source = preview.sources.find((candidate) => candidate.kind === "commit")!;
        assert.strictEqual(source.baseRef, firstParent);
        assert.strictEqual(source.headRef, mergeSha);
        assert.deepStrictEqual(
          source.files?.map((file) => file.path),
          ["README.md"],
        );
        assert.include(source.diff, "+# side commit");
        assert.notInclude(source.diff, "dirty tree");
        assert.notInclude(source.diff, "feature.txt");

        const patch = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          commitSha: mergeSha,
          file: { path: "README.md", previousPath: null, sourceKind: "commit" },
        });
        assert.include(
          patch.sources.find((candidate) => candidate.kind === "commit")!.diff,
          "+# side commit",
        );
        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, {
            sourceKind: "commit",
            baseRef: source.baseRef,
            headRef: source.headRef,
          }),
        );
        assert.deepStrictEqual(contents, {
          oldContents: "# test\n",
          newContents: "# side commit\n",
        });
      }),
    );

    it.effect("loads repository-relative files from nested directories and aliases", () =>
      Effect.gen(function* () {
        const directory = yield* makeTmpDir();
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const platform = yield* HostProcess.Platform;
        const cwd = path.join(directory, platform === "win32" ? "repository" : "repository\n ");
        yield* fileSystem.makeDirectory(cwd);
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "feature/nested"]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "committed\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "nested file"]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "changed\n");
        yield* writeTextFile(cwd, "untracked.txt", "new\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const nestedCwd = path.join(cwd, "nested");
        const clone = path.join(nestedCwd, "clone");
        yield* fileSystem.makeDirectory(clone);
        yield* initRepoWithCommit(clone);
        const projectDirectories = [nestedCwd];
        if (symlinksSupported) {
          const alias = path.join(directory, "alias");
          yield* fileSystem.symlink(nestedCwd, alias);
          projectDirectories.push(alias);
        }
        for (const projectDirectory of projectDirectories) {
          const preview = yield* driver.getReviewDiffPreview({
            cwd: projectDirectory,
            baseRef: initialBranch,
          });
          assert.equal(
            preview.sources.find((source) => source.kind === "working-tree")!.files!.length,
            3,
          );
          for (const source of preview.sources) {
            for (const file of source.files ?? []) {
              const scoped = yield* driver.getReviewDiffPreview({
                cwd: projectDirectory,
                baseRef: initialBranch,
                file: {
                  path: file.path,
                  previousPath: file.previousPath,
                  sourceKind: source.kind,
                  ...(file.changeType ? { changeType: file.changeType } : {}),
                },
              });
              const patch = scoped.sources.find((item) => item.kind === source.kind)!;
              assert.deepStrictEqual(patch.files, [file]);
              assert.include(patch.diff, `b/${file.path}`);
            }
          }
        }
      }),
    );

    // POSIX fails the exit code on the signal; Windows' taskkill /F exits 1.
    it.effect.each(["signal", "taskkill"] as const)(
      "reads only a stopped bounded patch when untracked files are over budget (%s)",
      (killedExit) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "README.md", "# tracked change\n");
          const untracked = Array.from({ length: 5001 }, (_, index) => `u-${index}.txt\0`).join("");
          const chunk = new TextEncoder().encode(`+${"x".repeat(1023)}`);
          const patchChunks = 1024;
          let emittedPatchChunks = 0;
          let patchKilled = false;
          let numstatReads = 0;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              if (command.args.includes("--numstat")) numstatReads += 1;
              if (command.args.includes("ls-files") && command.args.includes("--others")) {
                return Effect.succeed(makeSuccessfulHandle(untracked));
              }
              if (command.args.includes("--patch")) {
                return Effect.succeed(
                  ChildProcessSpawner.makeHandle({
                    ...makeSuccessfulHandle(""),
                    exitCode: Effect.suspend(() =>
                      patchKilled && killedExit === "taskkill"
                        ? Effect.succeed(ChildProcessSpawner.ExitCode(1))
                        : patchKilled
                          ? Effect.fail(
                              PlatformError.systemError({
                                _tag: "Unknown",
                                module: "ChildProcess",
                                method: "exitCode",
                              }),
                            )
                          : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                    ),
                    kill: () =>
                      Effect.sync(() => {
                        patchKilled = true;
                      }),
                    // One chunk per pull, like a pipe, until killed or out of output.
                    stdout: Stream.fromEffectRepeat(
                      Effect.sync(() => {
                        emittedPatchChunks += 1;
                        return chunk;
                      }),
                    ).pipe(
                      Stream.takeWhile(() => !patchKilled && emittedPatchChunks <= patchChunks),
                    ),
                  }),
                );
              }
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            metadataOnly: true,
            sourceKind: "working-tree",
          });

          // The file list stays honestly unknown, with the bounded patch in its place.
          const source = preview.sources.find((source) => source.kind === "working-tree")!;
          assert.isUndefined(source.files);
          assert.isUndefined(source.patchesDeferred);
          assert.isTrue(source.truncated);
          assert.isUndefined(preview.incomplete);
          assert.isAbove(source.diff.length, 0);
          assert.isAtMost(source.diff.length, 120_000 + 64);
          // Statistics the partial preview drops are not read, and Git stops at the cap.
          assert.equal(numstatReads, 0);
          assert.isTrue(patchKilled);
          assert.isBelow(emittedPatchChunks, patchChunks);
        }),
    );

    it.effect(
      "lists untracked files for a file the preview called tracked only when it is not",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "tracked.txt", "one\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "tracked"]);
          yield* writeTextFile(cwd, "tracked.txt", "two\n");
          yield* writeTextFile(cwd, "README.md", "dirty\n");
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          let listings = 0;
          const spawner = ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command) && command.args.includes("--others")) {
              listings++;
            }
            return delegate.spawn(command);
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          const read = (path: string, changeType?: "change") =>
            driver
              .getReviewDiffPreview({
                cwd,
                file: {
                  path,
                  previousPath: null,
                  sourceKind: "working-tree",
                  ...(changeType ? { changeType } : {}),
                },
              })
              .pipe(Effect.map((preview) => preview.sources[0]!));

          const tracked = yield* read("tracked.txt", "change");
          assert.include(tracked.diff, "+two");
          assert.equal(listings, 0);

          // A stale hint: the file left the index after the preview listed it.
          yield* git(cwd, ["rm", "--cached", "-q", "README.md"]);
          const stale = yield* read("README.md", "change");
          assert.equal(listings, 1);
          assert.deepStrictEqual(stale, yield* read("README.md"));
        }),
    );

    it.effect("rejects a file selector for a different source than the request", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "dirty\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const file = { path: "README.md", previousPath: null };

        for (const [sourceKind, fileKind] of [
          ["working-tree", "branch-range"],
          ["branch-range", "working-tree"],
        ] as const) {
          const conflict = yield* driver
            .getReviewDiffPreview({ cwd, sourceKind, file: { ...file, sourceKind: fileKind } })
            .pipe(Effect.flip);
          assert.equal(conflict.operation, "GitVcsDriver.getReviewDiffPreview");
          assert.equal(conflict.detail, "Review source selectors must agree.");
        }
      }),
    );

    it.effect("reads complete tracked and untracked manifests beyond 1 MB", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const mergeBase = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* writeTextFile(cwd, "untracked.txt", "untracked content\n");
        const paths = Array.from({ length: 5000 }, (_, index) => `${"a".repeat(220)}-${index}.txt`);
        const stats = paths.map((path) => `1\t0\t${path}\0`).join("");
        const untracked = [...paths, "untracked.txt"].join("\0") + "\0";
        assert.isAbove(stats.length, 1024 * 1024);
        assert.isAbove(untracked.length, 1024 * 1024);
        let readLargeUntracked = false;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            if (command.args.includes("--numstat") && command.args.includes(mergeBase)) {
              return Effect.succeed(makeSuccessfulHandle(stats));
            }
            if (command.args.includes("ls-files") && command.args.includes("--others")) {
              return Effect.succeed(makeSuccessfulHandle(readLargeUntracked ? untracked : ""));
            }
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const branch = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
        });
        const files = branch.sources.find((source) => source.kind === "branch-range")!.files!;
        assert.equal(files.length, paths.length);
        assert.equal(files.at(-1)?.path, paths.at(-1));
        assert.equal(
          files.reduce((total, file) => total + file.additions, 0),
          paths.length,
        );
        readLargeUntracked = true;
        const dirty = yield* driver.getReviewDiffPreview({
          cwd,
          file: { path: "untracked.txt", previousPath: null, sourceKind: "working-tree" },
        });
        const source = dirty.sources.find((source) => source.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          {
            path: "untracked.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        assert.include(source.diff, "+untracked content");
      }),
    );

    it.effect(
      "returns an incomplete selected tracked preview while untracked discovery is held",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "README.md", "changed\n");
          yield* writeTextFile(cwd, "new.txt", "untracked\n");
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let untrackedReads = 0;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (ChildProcess.isStandardCommand(command) && command.args.includes("--others")) {
                assert.equal(
                  ++untrackedReads,
                  1,
                  "tracked preview must not enumerate untracked files",
                );
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const full = yield* driver
            .getReviewDiffPreview({ cwd, sourceKind: "working-tree" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* Effect.gen(function* () {
            const preview = yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              trackedOnly: true,
            });
            assert.isTrue(preview.incomplete);
            assert.deepStrictEqual(
              preview.sources.map((source) => source.kind),
              ["working-tree"],
            );
            assert.include(preview.sources[0]!.diff, "+changed");
            assert.notInclude(preview.sources[0]!.diff, "untracked");
            const metadata = yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              trackedOnly: true,
              metadataOnly: true,
            });
            assert.isTrue(metadata.incomplete);
            assert.deepStrictEqual(metadata.sources[0]!.files, preview.sources[0]!.files);
            assert.isTrue(metadata.sources[0]!.patchesDeferred);
            assert.isEmpty(metadata.sources[0]!.diff);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
          const complete = yield* Fiber.join(full);
          assert.isUndefined(complete.incomplete);
          assert.include(complete.sources[0]!.diff, "+untracked");
          yield* writeTextFile(cwd, "README.md", "edited again\n");
          const refreshed = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: "missing-base",
            sourceKind: "working-tree",
            trackedOnly: true,
          });
          assert.include(refreshed.sources[0]!.diff, "+edited again");
        }),
    );

    it.effect("propagates patch failures instead of reporting an empty complete diff", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "changed\n");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.args.includes("--patch")
            ? Effect.succeed(makeNonRepositoryHandle())
            : delegate.spawn(command),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const result = yield* driver.getReviewDiffPreview({ cwd }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.equal(result.failure.operation, "GitVcsDriver.getReviewDiffPreview.patch");
        }
        const metadata = yield* driver.getReviewDiffPreview({
          cwd,
          sourceKind: "working-tree",
          metadataOnly: true,
        });
        assert.isTrue(metadata.sources[0]!.patchesDeferred);
        assert.isEmpty(metadata.sources[0]!.diff);
        assert.deepStrictEqual(metadata.sources[0]!.files, [
          {
            path: "README.md",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
        ]);
      }),
    );

    it.effect("drops an unterminated path from truncated NUL-separated git output", () =>
      Effect.sync(() => {
        const paths = splitNullSeparatedGitStdoutPaths({
          stdout: "complete.txt\0partial",
          stdoutTruncated: true,
        });

        assert.deepStrictEqual(paths, ["complete.txt"]);
      }),
    );

    it.effect(
      "returns completionDelta unchanged or append-files on completionToken pass 2 and falls back on renames",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeTextFile(cwd, "README.md", "changed\n");

          // Zero untracked files: opt-in completionDelta short-circuits without resending sources.
          const trackedNoUntracked = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          assert.isTrue(trackedNoUntracked.incomplete);
          assert.isDefined(trackedNoUntracked.completionToken);
          const unchanged = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedNoUntracked.completionToken!,
            completionDelta: true,
          });
          assert.equal(unchanged.completionMode, "unchanged");
          assert.deepStrictEqual(unchanged.sources, []);
          assert.isUndefined(unchanged.incomplete);

          // Legacy pass 2 without completionDelta still receives the full sources payload.
          const trackedLegacy = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          const legacyComplete = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedLegacy.completionToken!,
          });
          assert.isUndefined(legacyComplete.completionMode);
          assert.deepStrictEqual(
            legacyComplete.sources[0]!.files?.map((file) => file.path),
            ["README.md"],
          );

          // With an untracked file added, metadataOnly completionDelta sends only the new file.
          yield* writeTextFile(cwd, "untracked.txt", "new line\n");
          const trackedWithUntracked = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          assert.deepStrictEqual(
            trackedWithUntracked.sources[0]!.files?.map((file) => file.path),
            ["README.md"],
          );
          const appended = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedWithUntracked.completionToken!,
            completionDelta: true,
          });
          assert.equal(appended.completionMode, "append-files");
          assert.deepStrictEqual(
            appended.sources[0]!.files?.map((file) => file.path),
            ["untracked.txt"],
          );

          // An unstaged rename alters a pass-1 tracked entry (deleted -> renamed), so fall back to full payload.
          yield* writeTextFile(cwd, "origin.txt", "line 1\nline 2\nline 3\nline 4\n");
          yield* git(cwd, ["add", "origin.txt"]);
          yield* git(cwd, ["commit", "-m", "Add origin.txt"]);
          yield* fileSystem.remove(path.join(cwd, "origin.txt"));
          yield* writeTextFile(cwd, "renamed.txt", "line 1\nline 2\nline 3\nline 4\n");
          const trackedBeforeRename = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          const renameFallback = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: trackedBeforeRename.completionToken!,
            completionDelta: true,
          });
          assert.isUndefined(renameFallback.completionMode);
          assert.isTrue(
            renameFallback.sources[0]!.files?.some(
              (file) => file.path === "renamed.txt" && file.previousPath === "origin.txt",
            ),
          );
        }),
    );

    it.effect(
      "attaches stable per-file fingerprints when includeFileFingerprints is requested",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "a.txt", "aaa\n");
          yield* writeTextFile(cwd, "b.txt", "bbb\n");
          yield* writeTextFile(cwd, "gone.txt", "gone\n");
          yield* git(cwd, ["add", "a.txt", "b.txt", "gone.txt"]);
          yield* git(cwd, ["commit", "-m", "Add a and b"]);
          yield* writeTextFile(cwd, "a.txt", "111\n");
          yield* writeTextFile(cwd, "b.txt", "222\n");
          // A deletion makes rename detection hash the untracked file in the preview.
          yield* git(cwd, ["rm", "-q", "gone.txt"]);
          yield* writeTextFile(cwd, "new.txt", "new\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const withoutFlag = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
          });
          assert.isUndefined(withoutFlag.sources[0]!.files?.[0]?.fingerprint);

          const first = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const second = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const fpOf = (preview: ReviewDiffPreviewResult, filePath: string) =>
            preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;
          const aFirst = fpOf(first, "a.txt");
          const bFirst = fpOf(first, "b.txt");
          assert.isDefined(aFirst);
          assert.isDefined(bFirst);
          assert.equal(fpOf(second, "a.txt"), aFirst);
          assert.equal(fpOf(second, "b.txt"), bFirst);
          // A file read carries the same fingerprint, so clients can match a patch to its preview.
          for (const stat of first.sources[0]!.files?.filter((file) =>
            ["a.txt", "new.txt"].includes(file.path),
          ) ?? []) {
            const patch = yield* driver.getReviewDiffPreview({
              cwd,
              includeFileFingerprints: true,
              file: {
                sourceKind: "working-tree",
                path: stat.path,
                previousPath: null,
                ...(stat.changeType ? { changeType: stat.changeType } : {}),
              },
            });
            assert.isDefined(stat.fingerprint);
            assert.equal(patch.sources[0]!.files?.[0]?.fingerprint, stat.fingerprint);
          }

          // A file that changes between its stat hash and its patch read carries no fingerprint, so
          // restoring the hashed content cannot make a client keep the mismatched patch.
          const delegate = yield* FileSystem.FileSystem;
          const racing = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...delegate,
                open: (filePath, options) =>
                  delegate
                    .open(filePath, options)
                    .pipe(
                      Effect.tap(() =>
                        Effect.addFinalizer(() =>
                          delegate
                            .writeFileString(filePath, "raced\n")
                            .pipe(Effect.orElseSucceed(() => undefined)),
                        ),
                      ),
                    ),
              }),
            ),
            Effect.provide(layerServerConfig),
          );
          for (const stat of first.sources[0]!.files?.filter((file) =>
            ["a.txt", "new.txt"].includes(file.path),
          ) ?? []) {
            const patch = yield* racing.getReviewDiffPreview({
              cwd,
              includeFileFingerprints: true,
              file: {
                sourceKind: "working-tree",
                path: stat.path,
                previousPath: null,
                ...(stat.changeType ? { changeType: stat.changeType } : {}),
              },
            });
            assert.include(patch.sources[0]!.diff, "+raced");
            assert.isUndefined(patch.sources[0]!.files?.[0]?.fingerprint);
          }

          // Same byte length and line counts within the same tick must still move a.txt's fingerprint only.
          yield* writeTextFile(cwd, "a.txt", "333\n");
          const afterEdit = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          assert.isDefined(fpOf(afterEdit, "a.txt"));
          assert.notEqual(fpOf(afterEdit, "a.txt"), aFirst);
          assert.equal(fpOf(afterEdit, "b.txt"), bFirst);
        }),
    );

    // A driver that runs `race.current.before` right before `git diff --patch` starts and
    // `race.current.after` right after it exits, so a test can change the repo only while Git
    // reads a patch.
    // `gitConfig` (`-c` pairs) outranks the test setup's environment config in every Git command.
    const makePatchRaceDriver = Effect.fnUntraced(function* (
      gitConfig: ReadonlyArray<string> = [],
    ) {
      const race: {
        current:
          | { readonly before: Effect.Effect<void>; readonly after: Effect.Effect<void> }
          | undefined;
      } = { current: undefined };
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((original) =>
        Effect.gen(function* () {
          const command =
            ChildProcess.isStandardCommand(original) && gitConfig.length > 0
              ? ChildProcess.make(
                  original.command,
                  [...gitConfig.flatMap((entry) => ["-c", entry]), ...original.args],
                  original.options,
                )
              : original;
          const hooks =
            ChildProcess.isStandardCommand(command) && command.args.includes("--patch")
              ? race.current
              : undefined;
          if (hooks === undefined) return yield* delegate.spawn(command);
          yield* hooks.before;
          const handle = yield* delegate.spawn(command);
          return ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: handle.exitCode.pipe(Effect.tap(() => hooks.after)),
          });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      return { driver, race };
    });

    it.effect(
      "omits a file read's fingerprint when content, mode, or attributes change only while Git reads the patch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "a.txt", "base\n");
          yield* git(cwd, ["add", "a.txt"]);
          yield* git(cwd, ["commit", "-m", "Add a"]);
          const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "a.txt", "AAA\n");
          const fileSystem = yield* FileSystem.FileSystem;
          const write = (relativePath: string, contents: string) =>
            fileSystem
              .writeFileString(NodePath.join(cwd, relativePath), contents)
              .pipe(Effect.orDie);
          const { driver, race } = yield* makePatchRaceDriver();
          const readPreview = (commit?: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                ...(commit === undefined
                  ? { sourceKind: "working-tree" as const }
                  : { commitSha: commit }),
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === "a.txt")?.fingerprint,
                ),
              );
          const readPatch = (commit?: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                includeFileFingerprints: true,
                ...(commit === undefined
                  ? {
                      file: {
                        sourceKind: "working-tree" as const,
                        path: "a.txt",
                        previousPath: null,
                        changeType: "change" as const,
                      },
                    }
                  : {
                      commitSha: commit,
                      file: { sourceKind: "commit" as const, path: "a.txt", previousPath: null },
                    }),
              })
              .pipe(
                Effect.map((result) => ({
                  diff: result.sources[0]!.diff,
                  fingerprint: result.sources[0]!.files?.[0]?.fingerprint,
                })),
              );
          const fingerprint = yield* readPreview();
          assert.isDefined(fingerprint);
          assert.equal((yield* readPatch()).fingerprint, fingerprint);

          // A -> B -> A: the stats before and after the patch both hash AAA, but Git diffed BBB.
          race.current = { before: write("a.txt", "BBB\n"), after: write("a.txt", "AAA\n") };
          const swapped = yield* readPatch();
          assert.include(swapped.diff, "+BBB");
          assert.isUndefined(swapped.fingerprint);

          // Both blobs' OIDs start with 3db7d758, so only whole OIDs tell them apart.
          yield* writeTextFile(cwd, "a.txt", "variant008655\n");
          const variantFingerprint = yield* readPreview();
          race.current = undefined;
          assert.equal((yield* readPatch()).fingerprint, variantFingerprint);
          race.current = {
            before: write("a.txt", "variant015094\n"),
            after: write("a.txt", "variant008655\n"),
          };
          const collided = yield* readPatch();
          assert.include(collided.diff, "+variant015094");
          assert.isUndefined(collided.fingerprint);

          // A mode change only while Git reads the patch leaves the same blobs on both sides. The
          // test setup turns off `core.filemode`, so Git takes the worktree mode from the index.
          const gitDriver = yield* GitVcsDriver.GitVcsDriver;
          const baseBlob = yield* git(cwd, ["rev-parse", "HEAD:a.txt"]);
          const setMode = (mode: string) =>
            git(cwd, ["update-index", "--cacheinfo", `${mode},${baseBlob},a.txt`]).pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
              Effect.orDie,
              Effect.asVoid,
            );
          race.current = { before: setMode("100755"), after: setMode("100644") };
          const executable = yield* readPatch();
          assert.include(executable.diff, "new mode 100755");
          assert.isUndefined(executable.fingerprint);

          // An attribute added before Git reads the patch makes it binary; it is removed only
          // after the request, so the stat after the patch must read attributes again.
          yield* writeTextFile(cwd, "a.txt", "AAA\n");
          race.current = { before: write(".gitattributes", "a.txt -diff\n"), after: Effect.void };
          const binary = yield* readPatch();
          race.current = undefined;
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          assert.include(binary.diff, "Binary files");
          assert.isUndefined(binary.fingerprint);
          assert.equal((yield* readPatch()).fingerprint, fingerprint);

          // Commit reads too: attributes can change what Git diffs between two fixed commits.
          const commitFingerprint = yield* readPreview(commitSha);
          assert.isDefined(commitFingerprint);
          assert.equal((yield* readPatch(commitSha)).fingerprint, commitFingerprint);
          race.current = { before: write(".gitattributes", "a.txt -diff\n"), after: Effect.void };
          const binaryCommit = yield* readPatch(commitSha);
          race.current = undefined;
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          assert.include(binaryCommit.diff, "Binary files");
          assert.isUndefined(binaryCommit.fingerprint);
          assert.equal((yield* readPatch(commitSha)).fingerprint, commitFingerprint);
        }),
    );

    it.effect.each(["text=auto", "core.autocrlf=true"])(
      "confirms CRLF patch fingerprints against the index with %s",
      (source) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const attributes = source === "text=auto" ? "* text=auto" : "";
          yield* writeTextFile(cwd, ".gitattributes", attributes);
          yield* writeTextFile(cwd, "a.txt", "line1\n");
          yield* git(cwd, ["add", ".gitattributes", "a.txt"]);
          yield* git(cwd, ["commit", "-m", "Add a"]);
          // Git keeps a worktree file's CRLF when its index entry already has CRLF.
          yield* writeTextFile(cwd, "a.txt", "line1\r\nline2\r\n");
          const crlfBlob = yield* git(cwd, ["hash-object", "-w", "--no-filters", "a.txt"]);
          yield* git(cwd, ["update-index", "--cacheinfo", `100644,${crlfBlob},a.txt`]);
          yield* writeTextFile(cwd, "a.txt", "line1\r\nline2\r\nline3\r\n");
          yield* writeTextFile(cwd, "new.txt", "new\r\n");
          yield* writeTextFile(cwd, "lf.txt", "lf\n");
          const fileSystem = yield* FileSystem.FileSystem;
          const write = (contents: string) =>
            fileSystem.writeFileString(NodePath.join(cwd, "a.txt"), contents).pipe(Effect.orDie);
          const { driver, race } = yield* makePatchRaceDriver(
            source === "text=auto" ? [] : [source],
          );
          const read = Effect.fnUntraced(function* (filePath: string) {
            const preview = yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const stat = preview.sources[0]!.files?.find((file) => file.path === filePath);
            assert.isDefined(stat?.fingerprint);
            const patch = yield* driver.getReviewDiffPreview({
              cwd,
              includeFileFingerprints: true,
              file: {
                sourceKind: "working-tree",
                path: filePath,
                previousPath: null,
                ...(stat?.changeType ? { changeType: stat.changeType } : {}),
              },
            });
            return {
              fingerprint: stat?.fingerprint,
              patchFingerprint: patch.sources[0]!.files?.[0]?.fingerprint,
              diff: patch.sources[0]!.diff,
            };
          });
          const staged = yield* read("a.txt");
          const untracked = yield* read("new.txt");
          // Bytes the path's filters leave alone keep their fingerprint in a file read.
          const lf = yield* read("lf.txt");
          assert.equal(lf.patchFingerprint, lf.fingerprint);
          // The CRLF index suppresses conversion. The untracked file has an empty index blob.
          assert.isUndefined(staged.patchFingerprint);
          assert.equal(untracked.patchFingerprint, untracked.fingerprint);
          // CRLF swapped for LF only while Git reads the patch cannot keep a stale fingerprint.
          race.current = {
            before: write("line1\nline2\nline3\n"),
            after: write("line1\r\nline2\r\nline3\r\n"),
          };
          const swapped = yield* read("a.txt");
          race.current = undefined;
          assert.notInclude(swapped.diff, "-line1");
          assert.isUndefined(swapped.patchFingerprint);
          assert.equal(swapped.fingerprint, staged.fingerprint);

          // Swap only the index during --patch. The unfiltered bytes still match both stats.
          const lfBlob = yield* git(cwd, ["rev-parse", "HEAD:a.txt"]);
          const gitDriver = yield* GitVcsDriver.GitVcsDriver;
          const setIndex = (blob: string) =>
            git(cwd, ["update-index", "--cacheinfo", `100644,${blob},a.txt`]).pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
              Effect.orDie,
              Effect.asVoid,
            );
          race.current = { before: setIndex(lfBlob), after: setIndex(crlfBlob) };
          const indexSwap = yield* read("a.txt");
          race.current = undefined;
          assert.notInclude(indexSwap.diff, "-line1");
          assert.equal(indexSwap.fingerprint, staged.fingerprint);
          assert.isUndefined(indexSwap.patchFingerprint);

          yield* git(cwd, ["restore", "--staged", "a.txt"]);
          const restored = yield* read("a.txt");
          assert.include(staged.diff, "-line1");
          assert.notInclude(restored.diff, "-line1");
          assert.notEqual(restored.fingerprint, staged.fingerprint);
          // An LF index blob makes Git convert the CRLF bytes, so the file read keeps its fingerprint.
          assert.equal(restored.patchFingerprint, restored.fingerprint);
          assert.equal((yield* read("new.txt")).fingerprint, untracked.fingerprint);

          yield* write("line1\r\nline2\nline3\r\n");
          const mixed = yield* read("a.txt");
          assert.equal(mixed.patchFingerprint, mixed.fingerprint);

          // A second clean transformation must not count as newline conversion.
          yield* writeTextFile(cwd, ".gitattributes", attributes + "\na.txt ident\n");
          yield* write("line1\r\n$Id: transformed $\r\n");
          assert.isUndefined((yield* read("a.txt")).patchFingerprint);
        }),
    );

    it.effect("omits fingerprints while replace refs swap diffed objects", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "a.txt", "one\n");
        yield* git(cwd, ["add", "a.txt"]);
        yield* git(cwd, ["commit", "-m", "one"]);
        yield* writeTextFile(cwd, "a.txt", "two\n");
        yield* git(cwd, ["add", "a.txt"]);
        yield* git(cwd, ["commit", "-m", "two"]);
        const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const read = () =>
          driver.getReviewDiffPreview({
            cwd,
            commitSha,
            metadataOnly: true,
            includeFileFingerprints: true,
          });
        const before = yield* read();
        // The replacement keeps the raw OIDs and line counts that fingerprints hash.
        yield* writeTextFile(cwd, "three.txt", "six\n");
        const replacement = yield* git(cwd, ["hash-object", "-w", "three.txt"]);
        const original = yield* git(cwd, ["rev-parse", `${commitSha}:a.txt`]);
        yield* git(cwd, ["replace", original, replacement]);
        const patch = yield* driver.getReviewDiffPreview({
          cwd,
          commitSha,
          file: { sourceKind: "commit", path: "a.txt", previousPath: null },
        });
        assert.include(patch.sources[0]!.diff, "+six");
        const after = yield* read();
        const fp = (preview: ReviewDiffPreviewResult) =>
          preview.sources[0]!.files?.find((file) => file.path === "a.txt")?.fingerprint;
        assert.isDefined(fp(before));
        assert.isUndefined(fp(after));
      }),
    );

    it.effect(
      "omits fingerprints instead of using size+mtime when dirty files exceed the hashing budget",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const files = [
            "small.txt",
            "oversized.txt",
            ...Array.from(
              { length: 10 },
              (_, index) => `chunk-${String(index).padStart(2, "0")}.txt`,
            ),
          ];
          for (const file of files) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...files]);
          yield* git(cwd, ["commit", "-m", "Add budget fixture files"]);

          yield* writeTextFile(cwd, "small.txt", "edited\n");
          // Exceeds the 128 KiB per-file hash cap.
          yield* writeTextFile(cwd, "oversized.txt", `${"x".repeat(130 * 1024)}\n`);
          // Ten 120 KiB dirty files exceed the 1 MiB per-preview total hash budget.
          const chunkBody = `${"y".repeat(120 * 1024)}\n`;
          for (let index = 0; index < 10; index += 1) {
            yield* writeTextFile(cwd, `chunk-${String(index).padStart(2, "0")}.txt`, chunkBody);
          }

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const fpOf = (filePath: string) =>
            preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.isUndefined(fpOf("oversized.txt"));
          assert.include(fpOf("chunk-00.txt") ?? "", ":wt-");
          assert.isUndefined(fpOf("chunk-09.txt"));
          assert.include(fpOf("small.txt") ?? "", ":wt-");
        }),
    );

    it.effect(
      "bounds working-tree fingerprint reads and charges actual bytes when files grow after stat",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "stable.txt", "base\n");
          yield* writeTextFile(cwd, "grows-over-file-cap.txt", "base\n");
          yield* git(cwd, ["add", "stable.txt", "grows-over-file-cap.txt"]);
          yield* git(cwd, ["commit", "-m", "Add growing-file fixture"]);

          yield* writeTextFile(cwd, "stable.txt", "edited\n");
          yield* writeTextFile(cwd, "grows-over-file-cap.txt", "small\n");

          const delegate = yield* FileSystem.FileSystem;
          const digest = yield* Digest.Digest;
          const oversizedBody = new Uint8Array(300 * 1024).fill(0x78);
          const sharedChunkBody = Uint8Array.from(
            { length: 120 * 1024 },
            (_, index) => index & 0xff,
          );
          const expectedGrowingHash = Hex.encode(
            yield* digest.digest(Digest.sha256, sharedChunkBody),
          ).slice(0, 16);
          const growingSharedFiles = Array.from(
            { length: 10 },
            (_, index) => `grows-${String(index).padStart(2, "0")}.txt`,
          );
          const grownPaths = new Set<string>();
          const readFileCalls: Array<string> = [];
          const bytesReadByName = new Map<string, number>();

          const wrappedFileSystem = FileSystem.FileSystem.of({
            ...delegate,
            readFile: (filePath) => {
              readFileCalls.push(filePath);
              return delegate.readFile(filePath);
            },
            stat: Effect.fnUntraced(function* (filePath) {
              const info = yield* delegate.stat(filePath);
              const name = NodePath.basename(filePath);
              if (!grownPaths.has(name)) {
                if (name === "grows-over-file-cap.txt") {
                  grownPaths.add(name);
                  yield* delegate.writeFile(filePath, oversizedBody);
                } else if (growingSharedFiles.includes(name)) {
                  grownPaths.add(name);
                  yield* delegate.writeFile(filePath, sharedChunkBody);
                }
              }
              return info;
            }),
            open: (filePath, options) =>
              delegate.open(filePath, options).pipe(
                Effect.map((handle): FileSystem.File => {
                  const name = NodePath.basename(filePath);
                  return {
                    ...handle,
                    read: (buffer, readOptions) =>
                      handle.read(buffer, readOptions).pipe(
                        Effect.tap((bytesRead) =>
                          Effect.sync(() => {
                            bytesReadByName.set(name, (bytesReadByName.get(name) ?? 0) + bytesRead);
                          }),
                        ),
                      ),
                    readAlloc: (size, readOptions) =>
                      handle.readAlloc(size, readOptions).pipe(
                        Effect.tap((chunk) =>
                          Effect.sync(() => {
                            if (Option.isSome(chunk)) {
                              bytesReadByName.set(
                                name,
                                (bytesReadByName.get(name) ?? 0) + chunk.value.byteLength,
                              );
                            }
                          }),
                        ),
                      ),
                  };
                }),
              ),
          });

          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
            Effect.provide(layerServerConfig),
          );

          // Phase 1: a single file growing past the 128 KiB per-file cap stops at 128 KiB + 1.
          const perFilePreview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const perFileFp = (filePath: string) =>
            perFilePreview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.deepEqual(
            readFileCalls.filter((filePath) =>
              ["stable.txt", "grows-over-file-cap.txt"].includes(NodePath.basename(filePath)),
            ),
            [],
          );
          assert.include(perFileFp("stable.txt") ?? "", ":wt-");
          assert.isUndefined(perFileFp("grows-over-file-cap.txt"));
          assert.equal(bytesReadByName.get("grows-over-file-cap.txt"), 128 * 1024 + 1);

          // Phase 2: ten files growing to 120 KiB each after stat stay within the 1 MiB shared budget.
          for (const file of growingSharedFiles) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...growingSharedFiles]);
          yield* git(cwd, ["commit", "-m", "Add shared-budget growing files"]);
          for (const file of growingSharedFiles) {
            yield* writeTextFile(cwd, file, "tiny\n");
          }
          bytesReadByName.clear();
          readFileCalls.length = 0;

          const sharedPreview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const sharedFp = (filePath: string) =>
            sharedPreview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.deepEqual(
            readFileCalls.filter((filePath) =>
              ["stable.txt", ...growingSharedFiles].includes(NodePath.basename(filePath)),
            ),
            [],
          );
          assert.include(sharedFp("stable.txt") ?? "", ":wt-");
          const fingerprintedGrowing = growingSharedFiles.filter(
            (name) => sharedFp(name)?.includes(`:wt-${expectedGrowingHash}-`) === true,
          );
          assert.equal(fingerprintedGrowing.length, 8);
          assert.equal(growingSharedFiles.filter((name) => sharedFp(name) === undefined).length, 2);
          const totalSharedBytesRead = ["stable.txt", ...growingSharedFiles].reduce(
            (sum, name) => sum + (bytesReadByName.get(name) ?? 0),
            0,
          );
          // Total read stays bounded by the 1 MiB shared budget plus at most one 1-byte overflow probe per growing file.
          assert.isAtMost(totalSharedBytesRead, 1024 * 1024 + growingSharedFiles.length);
        }),
    );

    it.effect(
      "shares one 1 MiB fingerprint budget and reuses per-path hashes across comparison sources",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const sharedFiles = Array.from(
            { length: 8 },
            (_, index) => `shared-${String(index).padStart(2, "0")}.txt`,
          );
          const wtOnlyFiles = Array.from(
            { length: 6 },
            (_, index) => `wt-only-${String(index).padStart(2, "0")}.txt`,
          );
          const brOnlyFiles = Array.from(
            { length: 6 },
            (_, index) => `br-only-${String(index).padStart(2, "0")}.txt`,
          );
          const chunk128KiB = (fillByte: number) => new Uint8Array(128 * 1024).fill(fillByte);

          const delegate = yield* FileSystem.FileSystem;
          for (const file of sharedFiles) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          for (const file of wtOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x41));
          }
          for (const file of brOnlyFiles) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...sharedFiles, ...wtOnlyFiles, ...brOnlyFiles]);
          yield* git(cwd, ["commit", "-m", "Add multi-source fingerprint fixtures"]);

          yield* git(cwd, ["checkout", "-b", "feature/shared-budget"]);
          yield* writeTextFile(cwd, sharedFiles[0]!, "committed-on-branch\n");
          for (const file of wtOnlyFiles) {
            yield* writeTextFile(cwd, file, "branch-edit\n");
          }
          for (const file of brOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x42));
          }
          yield* git(cwd, ["add", sharedFiles[0]!, ...wtOnlyFiles, ...brOnlyFiles]);
          yield* git(cwd, ["commit", "-m", "Diverge branch from base"]);

          const opensByName = new Map<string, number>();
          const bytesReadByName = new Map<string, number>();
          const wrappedFileSystem = FileSystem.FileSystem.of({
            ...delegate,
            open: (filePath, options) =>
              delegate.open(filePath, options).pipe(
                Effect.map((handle): FileSystem.File => {
                  const name = NodePath.basename(filePath);
                  opensByName.set(name, (opensByName.get(name) ?? 0) + 1);
                  return {
                    ...handle,
                    read: (buffer, readOptions) =>
                      handle.read(buffer, readOptions).pipe(
                        Effect.tap((bytesRead) =>
                          Effect.sync(() => {
                            bytesReadByName.set(name, (bytesReadByName.get(name) ?? 0) + bytesRead);
                          }),
                        ),
                      ),
                  };
                }),
              ),
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
            Effect.provide(layerServerConfig),
          );

          // Part 1: 8 dirty 128 KiB files appearing in both sources are hashed once and reused.
          for (const file of sharedFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x43));
          }
          const bothPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const wtSource = bothPreview.sources.find((source) => source.kind === "working-tree");
          const brSource = bothPreview.sources.find((source) => source.kind === "branch-range");
          assert.isDefined(wtSource);
          assert.isDefined(brSource);

          for (const file of sharedFiles) {
            const wtFp = wtSource!.files?.find((entry) => entry.path === file)?.fingerprint;
            const brFp = brSource!.files?.find((entry) => entry.path === file)?.fingerprint;
            assert.include(wtFp ?? "", ":wt-");
            assert.include(brFp ?? "", ":wt-");
            assert.equal(opensByName.get(file), 1);
          }
          const wtShared0 = wtSource!.files?.find(
            (entry) => entry.path === sharedFiles[0]!,
          )?.fingerprint;
          const brShared0 = brSource!.files?.find(
            (entry) => entry.path === sharedFiles[0]!,
          )?.fingerprint;
          assert.notEqual(wtShared0, brShared0);
          assert.equal(wtShared0?.split(":")[3], brShared0?.split(":")[3]);
          const part1BytesRead = sharedFiles.reduce(
            (sum, file) => sum + (bytesReadByName.get(file) ?? 0),
            0,
          );
          assert.isAtMost(part1BytesRead, 1024 * 1024);

          // Part 2: distinct dirty 128 KiB files across both sources share one 1 MiB budget,
          // while single-source previews retain the full 1 MiB budget.
          yield* git(cwd, ["checkout", "--", ...sharedFiles]);
          for (const file of wtOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x41));
          }
          for (const file of brOnlyFiles) {
            yield* writeTextFile(cwd, file, "staged-divergence\n");
          }
          yield* git(cwd, ["add", ...brOnlyFiles]);
          for (const file of brOnlyFiles) {
            yield* delegate.writeFile(NodePath.join(cwd, file), chunk128KiB(0x42));
          }
          opensByName.clear();
          bytesReadByName.clear();

          const splitPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const splitWt = splitPreview.sources.find((source) => source.kind === "working-tree")!;
          const splitBr = splitPreview.sources.find((source) => source.kind === "branch-range")!;
          const splitWtHashed = wtOnlyFiles.filter((file) =>
            splitWt.files?.find((entry) => entry.path === file)?.fingerprint?.includes(":wt-"),
          );
          const splitBrHashed = brOnlyFiles.filter((file) =>
            splitBr.files?.find((entry) => entry.path === file)?.fingerprint?.includes(":wt-"),
          );
          assert.equal(splitWtHashed.length + splitBrHashed.length, 8);
          const part2BytesRead = [...wtOnlyFiles, ...brOnlyFiles].reduce(
            (sum, file) => sum + (bytesReadByName.get(file) ?? 0),
            0,
          );
          assert.isAtMost(part2BytesRead, 1024 * 1024);

          const singleWtPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          assert.equal(
            wtOnlyFiles.filter((file) =>
              singleWtPreview.sources[0]!.files?.find(
                (entry) => entry.path === file,
              )?.fingerprint?.includes(":wt-"),
            ).length,
            wtOnlyFiles.length,
          );

          const singleBrPreview = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: "branch-range",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          assert.equal(
            brOnlyFiles.filter((file) =>
              singleBrPreview.sources[0]!.files?.find(
                (entry) => entry.path === file,
              )?.fingerprint?.includes(":wt-"),
            ).length,
            brOnlyFiles.length,
          );
        }),
    );

    it.effect(
      "reserves growth bytes before reading so concurrent overflow probes cannot make budget negative",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const fillFiles = Array.from(
            { length: 6 },
            (_, index) => `fill-${String(index).padStart(2, "0")}.txt`,
          );
          const allTracked = [
            ...fillFiles,
            "grows-over-cap.txt",
            "grows-last-byte.txt",
            "shrinks.txt",
            "after-refund.txt",
          ];
          for (const file of allTracked) {
            yield* writeTextFile(cwd, file, "base\n");
          }
          yield* git(cwd, ["add", ...allTracked]);
          yield* git(cwd, ["commit", "-m", "Add concurrent reservation fixtures"]);

          const delegate = yield* FileSystem.FileSystem;
          const digest = yield* Digest.Digest;
          // 6*128 KiB + 128 KiB + (128 KiB - 102) + 100 + 0 leaves exactly 2 unreserved bytes.
          for (const file of fillFiles) {
            yield* delegate.writeFile(
              NodePath.join(cwd, file),
              new Uint8Array(128 * 1024).fill(0x51),
            );
          }
          yield* delegate.writeFile(
            NodePath.join(cwd, "grows-over-cap.txt"),
            new Uint8Array(128 * 1024).fill(0x52),
          );
          yield* delegate.writeFile(
            NodePath.join(cwd, "grows-last-byte.txt"),
            new Uint8Array(128 * 1024 - 102).fill(0x53),
          );
          yield* delegate.writeFile(
            NodePath.join(cwd, "shrinks.txt"),
            new Uint8Array(100).fill(0x54),
          );
          yield* delegate.writeFile(NodePath.join(cwd, "after-refund.txt"), new Uint8Array(0));

          const afterRefundBody = new Uint8Array(100).fill(0x55);
          const expectedAfterRefundHash = Hex.encode(
            yield* digest.digest(Digest.sha256, afterRefundBody),
          ).slice(0, 16);
          const mutated = new Set<string>();
          let fillsClosed = 0;
          const allFillsClosed = yield* Deferred.make<void>();
          const growthReadStarted = yield* Deferred.make<void>();
          const overflowProbeDone = yield* Deferred.make<void>();
          const growsLastByteClosed = yield* Deferred.make<void>();
          const shrinksClosed = yield* Deferred.make<void>();
          let growsLastByteOneByteReads = 0;
          let overflowProbeRead = false;

          const wrappedFileSystem = FileSystem.FileSystem.of({
            ...delegate,
            stat: Effect.fnUntraced(function* (filePath) {
              const info = yield* delegate.stat(filePath);
              const name = NodePath.basename(filePath);
              if (!mutated.has(name)) {
                mutated.add(name);
                if (name === "grows-over-cap.txt") {
                  yield* delegate.writeFile(filePath, new Uint8Array(128 * 1024 + 10).fill(0x52));
                } else if (name === "grows-last-byte.txt") {
                  // Grows by 2 bytes: 1 byte for the initial probe and 1 byte for the growth read.
                  yield* delegate.writeFile(filePath, new Uint8Array(128 * 1024 - 100).fill(0x53));
                } else if (name === "shrinks.txt") {
                  yield* delegate.writeFile(filePath, new Uint8Array(0));
                } else if (name === "after-refund.txt") {
                  yield* delegate.writeFile(filePath, afterRefundBody);
                }
              }
              return info;
            }),
            open: Effect.fnUntraced(function* (filePath, options) {
              const name = NodePath.basename(filePath);
              if (name === "grows-over-cap.txt") {
                yield* Deferred.await(growthReadStarted);
              } else if (name === "grows-last-byte.txt") {
                yield* Deferred.await(allFillsClosed);
              } else if (name === "shrinks.txt") {
                yield* Deferred.await(growsLastByteClosed);
              } else if (name === "after-refund.txt") {
                yield* Deferred.await(shrinksClosed);
              }
              const handle = yield* delegate.open(filePath, options);
              if (fillFiles.includes(name)) {
                yield* Effect.addFinalizer(() =>
                  Effect.suspend(() => {
                    fillsClosed += 1;
                    return fillsClosed === fillFiles.length
                      ? Deferred.succeed(allFillsClosed, undefined).pipe(Effect.asVoid)
                      : Effect.void;
                  }),
                );
              } else if (name === "grows-over-cap.txt") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(overflowProbeDone, undefined).pipe(Effect.asVoid),
                );
              } else if (name === "grows-last-byte.txt") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(growsLastByteClosed, undefined).pipe(Effect.asVoid),
                );
              } else if (name === "shrinks.txt") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(shrinksClosed, undefined).pipe(Effect.asVoid),
                );
              }
              return {
                ...handle,
                read: (buffer, readOptions) =>
                  Effect.gen(function* () {
                    if (name === "grows-over-cap.txt" && buffer.byteLength === 1) {
                      overflowProbeRead = true;
                    }
                    if (name === "grows-last-byte.txt" && buffer.byteLength === 1) {
                      growsLastByteOneByteReads += 1;
                      if (growsLastByteOneByteReads === 2) {
                        yield* Deferred.succeed(growthReadStarted, undefined);
                        yield* Deferred.await(overflowProbeDone);
                      }
                    }
                    return yield* handle.read(buffer, readOptions);
                  }),
              };
            }),
          });

          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
            Effect.provide(layerServerConfig),
          );
          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            includeFileFingerprints: true,
          });
          const fpOf = (filePath: string) =>
            preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint;

          assert.isTrue(Deferred.isDoneUnsafe(growthReadStarted));
          assert.isTrue(Deferred.isDoneUnsafe(overflowProbeDone));
          assert.isTrue(overflowProbeRead);
          assert.isUndefined(fpOf("grows-over-cap.txt"));
          assert.include(fpOf("grows-last-byte.txt") ?? "", ":wt-");
          assert.include(fpOf("shrinks.txt") ?? "", ":wt-");
          assert.include(fpOf("after-refund.txt") ?? "", `:wt-${expectedAfterRefundHash}-`);
        }),
    );

    it.effect(
      "omits fingerprints for worktree gitlinks while retaining OID fingerprints for commit-to-commit gitlinks",
      () =>
        withGitFileProtocol(
          Effect.gen(function* () {
            const cwd = yield* makeTmpDir();
            const submoduleRepo = yield* makeTmpDir("git-submodule-fp-");
            yield* initRepoWithCommit(submoduleRepo);
            yield* writeTextFile(submoduleRepo, "sub.txt", "v1\n");
            yield* git(submoduleRepo, ["add", "sub.txt"]);
            yield* git(submoduleRepo, ["commit", "-m", "Submodule v1"]);
            const oldSubSha = yield* git(submoduleRepo, ["rev-parse", "HEAD"]);

            const { initialBranch } = yield* initRepoWithCommit(cwd);
            yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "sub"]);
            yield* git(cwd, ["commit", "-m", "Add submodule"]);

            yield* git(cwd, ["checkout", "-b", "feature/submodule-fp"]);
            const subPath = NodePath.join(cwd, "sub");
            yield* git(subPath, ["config", "user.email", "test@test.com"]);
            yield* git(subPath, ["config", "user.name", "Test"]);
            yield* writeTextFile(subPath, "sub.txt", "v2\n");
            yield* git(subPath, ["add", "sub.txt"]);
            yield* git(subPath, ["commit", "-m", "Submodule v2"]);
            const newSubSha = yield* git(subPath, ["rev-parse", "HEAD"]);

            // Stage the bumped gitlink, then dirty the submodule so `git diff --raw HEAD` emits a
            // non-zero submodule OID even though the patch carries a `-dirty` suffix.
            yield* git(cwd, ["add", "sub"]);
            yield* writeTextFile(subPath, "sub.txt", "dirty\n");

            const driver = yield* GitVcsDriver.GitVcsDriver;
            const worktreePreview = yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const wtSub = worktreePreview.sources[0]!.files?.find((file) => file.path === "sub");
            assert.isDefined(wtSub);
            assert.isUndefined(wtSub!.fingerprint);

            yield* git(cwd, ["commit", "-m", "Bump submodule"]);
            const bumpCommitSha = yield* git(cwd, ["rev-parse", "HEAD"]);

            const branchPreview = yield* driver.getReviewDiffPreview({
              cwd,
              baseRef: initialBranch,
              sourceKind: "branch-range",
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const brSub = branchPreview.sources[0]!.files?.find((file) => file.path === "sub");
            assert.isDefined(brSub);
            assert.isUndefined(brSub!.fingerprint);

            const commitPreview = yield* driver.getReviewDiffPreview({
              cwd,
              commitSha: bumpCommitSha,
              metadataOnly: true,
              includeFileFingerprints: true,
            });
            const commitSub = commitPreview.sources[0]!.files?.find((file) => file.path === "sub");
            assert.isDefined(commitSub?.fingerprint);
            const [oldMode, newMode, oldOid, newOidAndConversion, status] =
              commitSub!.fingerprint!.split(":");
            const [newOid, conversionHash] = newOidAndConversion!.split("-");
            assert.equal(oldMode, "160000");
            assert.equal(newMode, "160000");
            assert.isTrue(oldOid!.length >= 7 && oldSubSha.startsWith(oldOid!));
            assert.isTrue(newOid!.length >= 7 && newSubSha.startsWith(newOid!));
            assert.match(conversionHash!, /^[0-9a-f]{16}$/);
            assert.equal(status, "M");
          }),
        ),
    );

    it.effect(
      "changes working-tree fingerprints when attributes, indexed .gitattributes, or conversion config changes and omits them for external clean filters or oversized conversion config",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fileSystem = yield* FileSystem.FileSystem;
          yield* initRepoWithCommit(cwd);
          yield* writeTextFile(cwd, "doc.txt", "before\n");
          yield* writeTextFile(cwd, "nested/child.txt", "before\n");
          yield* git(cwd, ["add", "doc.txt", "nested/child.txt"]);
          yield* git(cwd, ["commit", "-m", "Add attribute test files"]);

          const identLine = "$Id: 0123456789abcdef0123456789abcdef01234567$\n";
          yield* writeTextFile(cwd, "doc.txt", identLine);
          yield* writeTextFile(cwd, "nested/child.txt", identLine);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const readFp = (targetCwd: string, filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd: targetCwd,
                sourceKind: "working-tree",
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );

          // Without attribute files, fingerprints stay stable and include the conversion digest.
          const beforeDoc = yield* readFp(cwd, "doc.txt");
          const beforeDocRepeat = yield* readFp(cwd, "doc.txt");
          const beforeChild = yield* readFp(cwd, "nested/child.txt");
          assert.isDefined(beforeDoc);
          assert.equal(beforeDocRepeat, beforeDoc);
          assert.match(beforeDoc!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);
          assert.isDefined(beforeChild);

          // Adding nested/.gitattributes changes nested/child.txt without busting root doc.txt.
          yield* writeTextFile(cwd, "nested/.gitattributes", "* ident\n");
          const docAfterNested = yield* readFp(cwd, "doc.txt");
          const childAfterNested = yield* readFp(cwd, "nested/child.txt");
          assert.equal(docAfterNested, beforeDoc);
          assert.isDefined(childAfterNested);
          assert.notEqual(childAfterNested, beforeChild);
          assert.match(childAfterNested!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          // Adding root .gitattributes without touching doc.txt's disk bytes changes its fingerprint.
          yield* writeTextFile(cwd, ".gitattributes", "* ident\n");
          const docWithIdent = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithIdent);
          assert.notEqual(docWithIdent, beforeDoc);
          assert.match(docWithIdent!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          // Updating root .gitattributes again changes the fingerprint again.
          yield* writeTextFile(cwd, ".gitattributes", "* -ident\n");
          const docWithNoIdent = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithNoIdent);
          assert.notEqual(docWithNoIdent, docWithIdent);

          // Changing built-in conversion config (core.autocrlf) changes fingerprints without changing file bytes.
          yield* git(cwd, ["config", "core.autocrlf", "false"]);
          const docWithAutocrlfFalse = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithAutocrlfFalse);
          yield* git(cwd, ["config", "core.autocrlf", "input"]);
          const docWithAutocrlfInput = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithAutocrlfInput);
          assert.notEqual(docWithAutocrlfInput, docWithAutocrlfFalse);
          yield* git(cwd, ["config", "--unset", "core.autocrlf"]);

          // Dirty files using external clean filters (filter.<name>.clean / .process) omit
          // fingerprints so mutating the external filter script never produces a stale cache key,
          // while non-filtered files in the same repo keep their fingerprints.
          const filterScriptsDir = yield* makeTmpDir("git-filter-scripts-");
          const cleanScriptPath = NodePath.join(filterScriptsDir, "clean.mjs");
          const processScriptPath = NodePath.join(filterScriptsDir, "process.mjs");
          const nodeBin = process.execPath.replaceAll("\\", "/");
          const readDocPatch = (targetCwd: string) =>
            driver
              .getReviewDiffPreview({
                cwd: targetCwd,
                sourceKind: "working-tree",
                file: { sourceKind: "working-tree", path: "doc.txt", previousPath: null },
              })
              .pipe(Effect.map((preview) => preview.sources[0]!.diff));
          const writeProcessScript = (output: string) =>
            writeTextFile(
              filterScriptsDir,
              "process.mjs",
              [
                'const pkt = (s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b]); };',
                'const flush = Buffer.from("0000");',
                'let buf = Buffer.alloc(0); let state = "handshake";',
                'process.stdin.on("data", (chunk) => {',
                "  buf = Buffer.concat([buf, chunk]);",
                "  while (buf.length >= 4) {",
                '    const len = Number.parseInt(buf.subarray(0, 4).toString("ascii"), 16);',
                "    if (len === 0) {",
                "      buf = buf.subarray(4);",
                '      if (state === "handshake") { process.stdout.write(Buffer.concat([pkt("git-filter-server\\n"), pkt("version=2\\n"), flush])); state = "caps"; }',
                '      else if (state === "caps") { process.stdout.write(Buffer.concat([pkt("capability=clean\\n"), flush])); state = "cmd"; }',
                '      else if (state === "cmd") { state = "content"; }',
                `      else { process.stdout.write(Buffer.concat([pkt("status=success\\n"), flush, pkt(${JSON.stringify(output)}), flush, flush])); state = "cmd"; }`,
                "      continue;",
                "    }",
                "    if (buf.length < len) break;",
                "    buf = buf.subarray(len);",
                "  }",
                "});",
                "",
              ].join("\n"),
            );
          yield* writeTextFile(
            filterScriptsDir,
            "clean.mjs",
            'process.stdout.write("filtered-v1\\n");\n',
          );
          yield* writeProcessScript("proc-v1\n");

          yield* writeTextFile(cwd, ".gitattributes", "doc.txt filter=custom\n");
          const docWithUnconfiguredFilter = yield* readFp(cwd, "doc.txt");
          const childBeforeFilterConfig = yield* readFp(cwd, "nested/child.txt");
          assert.isDefined(docWithUnconfiguredFilter);
          assert.isDefined(childBeforeFilterConfig);

          yield* git(cwd, [
            "config",
            "filter.custom.clean",
            `"${nodeBin}" "${cleanScriptPath.replaceAll("\\", "/")}"`,
          ]);
          const docWithCleanV1 = yield* readFp(cwd, "doc.txt");
          const childWithCleanConfig = yield* readFp(cwd, "nested/child.txt");
          assert.isUndefined(docWithCleanV1);
          assert.isDefined(childWithCleanConfig);
          assert.notEqual(childWithCleanConfig, childBeforeFilterConfig);
          assert.include(yield* readDocPatch(cwd), "+filtered-v1");

          // Mutating the external filter script changes git diff output while bytes/attrs/config stay identical.
          yield* writeTextFile(
            filterScriptsDir,
            "clean.mjs",
            'process.stdout.write("filtered-v2\\n");\n',
          );
          const docWithCleanV2 = yield* readFp(cwd, "doc.txt");
          assert.isUndefined(docWithCleanV2);
          assert.isDefined(yield* readFp(cwd, "nested/child.txt"));
          assert.include(yield* readDocPatch(cwd), "+filtered-v2");

          // Disabling filter.<name>.clean with an empty value still omits fingerprints when .process is active.
          yield* git(cwd, ["config", "--add", "filter.custom.clean", ""]);
          yield* git(cwd, [
            "config",
            "filter.custom.process",
            `"${nodeBin}" "${processScriptPath.replaceAll("\\", "/")}"`,
          ]);
          assert.isUndefined(yield* readFp(cwd, "doc.txt"));
          assert.isDefined(yield* readFp(cwd, "nested/child.txt"));
          assert.include(yield* readDocPatch(cwd), "+proc-v1");
          yield* writeProcessScript("proc-v2\n");
          assert.isUndefined(yield* readFp(cwd, "doc.txt"));
          assert.include(yield* readDocPatch(cwd), "+proc-v2");

          // Disabling .process too (leaving only smudge) restores fingerprinting for doc.txt.
          yield* git(cwd, ["config", "--add", "filter.custom.process", ""]);
          yield* git(cwd, ["config", "filter.custom.smudge", "cat"]);
          assert.isDefined(yield* readFp(cwd, "doc.txt"));
          yield* git(cwd, ["config", "--unset-all", "filter.custom.clean"]);
          yield* git(cwd, ["config", "--unset-all", "filter.custom.process"]);
          yield* git(cwd, ["config", "--unset-all", "filter.custom.smudge"]);

          // Deleting a staged .gitattributes from the worktree still reflects the indexed rules and updates when the index changes.
          yield* writeTextFile(cwd, ".gitattributes", "doc.txt binary\n");
          yield* git(cwd, ["add", ".gitattributes"]);
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          const docWithIndexedBinary = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithIndexedBinary);

          yield* writeTextFile(cwd, ".gitattributes", "doc.txt -binary\n");
          yield* git(cwd, ["add", ".gitattributes"]);
          yield* fileSystem.remove(NodePath.join(cwd, ".gitattributes"));
          const docWithIndexedText = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithIndexedText);
          assert.notEqual(docWithIndexedText, docWithIndexedBinary);

          yield* git(cwd, ["rm", "--cached", ".gitattributes"]);
          const docAfterIndexAttrsRemoved = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docAfterIndexAttrsRemoved);
          assert.notEqual(docAfterIndexAttrsRemoved, docWithIndexedText);
          assert.notEqual(docAfterIndexAttrsRemoved, docWithIndexedBinary);

          // Editing an external core.attributesFile changes fingerprints without editing .git/config.
          const externalAttrsDir = yield* makeTmpDir("git-external-attrs-");
          const externalAttrsPath = NodePath.join(externalAttrsDir, "attributes");
          yield* writeTextFile(externalAttrsDir, "attributes", "doc.txt ident\n");
          yield* git(cwd, ["config", "core.attributesFile", externalAttrsPath]);
          const docWithExternalV1 = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithExternalV1);
          yield* writeTextFile(externalAttrsDir, "attributes", "doc.txt binary\n");
          const docWithExternalV2 = yield* readFp(cwd, "doc.txt");
          assert.isDefined(docWithExternalV2);
          assert.notEqual(docWithExternalV2, docWithExternalV1);
          yield* git(cwd, ["config", "--unset", "core.attributesFile"]);

          // Linked worktrees resolve info/attributes through commondir and worktree-local config.
          const worktreeParent = yield* makeTmpDir();
          const linkedCwd = NodePath.join(worktreeParent, "linked");
          yield* git(cwd, ["worktree", "add", "-b", "attrs-wt", linkedCwd]);
          yield* writeTextFile(linkedCwd, "doc.txt", identLine);
          const linkedBeforeInfo = yield* readFp(linkedCwd, "doc.txt");
          assert.isDefined(linkedBeforeInfo);
          assert.match(linkedBeforeInfo!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          yield* writeTextFile(cwd, ".git/info/attributes", "* ident\n");
          const linkedAfterInfo = yield* readFp(linkedCwd, "doc.txt");
          assert.isDefined(linkedAfterInfo);
          assert.notEqual(linkedAfterInfo, linkedBeforeInfo);
          assert.match(linkedAfterInfo!, /:wt-[0-9a-f]{16}-[0-9a-f]{16}:M$/);

          yield* git(cwd, ["config", "extensions.worktreeConfig", "true"]);
          yield* git(linkedCwd, ["config", "--worktree", "filter.wt.clean", "cat"]);
          const linkedAfterWorktreeConfig = yield* readFp(linkedCwd, "doc.txt");
          assert.isDefined(linkedAfterWorktreeConfig);
          assert.notEqual(linkedAfterWorktreeConfig, linkedAfterInfo);

          // Conversion config exceeding the per-file byte budget omits wt- fingerprints cleanly.
          const configPath = NodePath.join(cwd, ".git", "config");
          const existingConfig = yield* fileSystem.readFileString(configPath);
          const padSection = [
            '[diff "oversized"]',
            ...Array.from(
              { length: 20 },
              (_, index) => `\tkey${String(index).padStart(2, "0")} = ${"x".repeat(8 * 1024)}`,
            ),
          ].join("\n");
          yield* fileSystem.writeFileString(configPath, `${existingConfig}\n${padSection}\n`);
          const docWithOversizedConfig = yield* readFp(cwd, "doc.txt");
          assert.isUndefined(docWithOversizedConfig);
        }),
    );

    it.effect(
      "changes OID-backed and symlink fingerprints when .gitattributes or info/attributes changes without changing OIDs",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fileSystem = yield* FileSystem.FileSystem;
          yield* writeTextFile(cwd, "committed.txt", "v1\n");
          yield* writeTextFile(cwd, "staged.txt", "before\n");
          yield* writeTextFile(cwd, "deleted.txt", "remove me\n");
          yield* writeTextFile(cwd, "old-dir/moved.txt", "line1\nline2\nline3\n");
          if (symlinksSupported) {
            yield* writeTextFile(cwd, "typechange.txt", "regular\n");
          }
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "Add OID attribute test fixtures"]);

          yield* git(cwd, ["checkout", "-b", "feature/oid-attrs"]);
          yield* writeTextFile(cwd, "committed.txt", "v2\n");
          yield* git(cwd, ["add", "committed.txt"]);
          yield* git(cwd, ["commit", "-m", "Update committed.txt"]);
          const commitSha = yield* git(cwd, ["rev-parse", "HEAD"]);

          // Stage-only worktree changes keep working tree equal to index so git emits nonzero OIDs.
          yield* writeTextFile(cwd, "staged.txt", "after\n");
          yield* git(cwd, ["add", "staged.txt"]);
          yield* git(cwd, ["rm", "deleted.txt"]);
          yield* writeTextFile(cwd, "new-dir/moved.txt", "line1\nline2\nline3\nline4\n");
          yield* git(cwd, ["rm", "old-dir/moved.txt"]);
          yield* git(cwd, ["add", "new-dir/moved.txt"]);
          if (symlinksSupported) {
            yield* fileSystem.remove(NodePath.join(cwd, "typechange.txt"));
            yield* fileSystem.symlink("target-a", NodePath.join(cwd, "typechange.txt"));
          }

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const readWorktreeFp = (filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                sourceKind: "working-tree",
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );
          const readCommitFp = (filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                commitSha,
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );
          const readBranchFp = (filePath: string) =>
            driver
              .getReviewDiffPreview({
                cwd,
                baseRef: initialBranch,
                sourceKind: "branch-range",
                metadataOnly: true,
                includeFileFingerprints: true,
              })
              .pipe(
                Effect.map(
                  (preview) =>
                    preview.sources[0]!.files?.find((file) => file.path === filePath)?.fingerprint,
                ),
              );

          // Without attribute files, OID-backed and symlink fingerprints include the conversion hash.
          const stagedBefore = yield* readWorktreeFp("staged.txt");
          const stagedBeforeRepeat = yield* readWorktreeFp("staged.txt");
          const deletedBefore = yield* readWorktreeFp("deleted.txt");
          const movedBefore = yield* readWorktreeFp("new-dir/moved.txt");
          const commitBefore = yield* readCommitFp("committed.txt");
          const commitBeforeRepeat = yield* readCommitFp("committed.txt");
          const branchBefore = yield* readBranchFp("committed.txt");
          const linkBefore = symlinksSupported
            ? yield* readWorktreeFp("typechange.txt")
            : undefined;

          assert.isDefined(stagedBefore);
          assert.equal(stagedBeforeRepeat, stagedBefore);
          assert.match(
            stagedBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.isDefined(deletedBefore);
          assert.match(deletedBefore!, /^100644:000000:[0-9a-f]{7,16}:0{7,16}-[0-9a-f]{16}:D$/);
          assert.isDefined(movedBefore);
          assert.match(
            movedBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:R\d+$/,
          );
          assert.isDefined(commitBefore);
          assert.equal(commitBeforeRepeat, commitBefore);
          assert.match(
            commitBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.isDefined(branchBefore);
          assert.match(
            branchBefore!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          if (symlinksSupported) {
            assert.isDefined(linkBefore);
            assert.match(
              linkBefore!,
              /^100644:120000:[0-9a-f]{7,16}:link-[0-9a-f]{16}-[0-9a-f]{16}:T$/,
            );
          }

          // Attributes under a rename's previousPath directory bust the renamed file only.
          yield* writeTextFile(cwd, "old-dir/.gitattributes", "*.txt binary\n");
          const movedAfterOldDir = yield* readWorktreeFp("new-dir/moved.txt");
          assert.isDefined(movedAfterOldDir);
          assert.notEqual(movedAfterOldDir, movedBefore);
          assert.match(
            movedAfterOldDir!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:R\d+$/,
          );
          assert.equal(yield* readWorktreeFp("staged.txt"), stagedBefore);
          assert.equal(yield* readCommitFp("committed.txt"), commitBefore);
          assert.equal(yield* readBranchFp("committed.txt"), branchBefore);

          // Adding root .gitattributes changes staged, deleted, commit, branch-range, and symlink fingerprints.
          yield* writeTextFile(cwd, ".gitattributes", "*.txt binary\n");
          const stagedWithBinary = yield* readWorktreeFp("staged.txt");
          const deletedWithBinary = yield* readWorktreeFp("deleted.txt");
          const commitWithBinary = yield* readCommitFp("committed.txt");
          const branchWithBinary = yield* readBranchFp("committed.txt");
          assert.isDefined(stagedWithBinary);
          assert.notEqual(stagedWithBinary, stagedBefore);
          assert.match(
            stagedWithBinary!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.equal(
            stagedWithBinary!.split(":")[3]!.split("-")[0],
            stagedBefore!.split(":")[3]!.split("-")[0],
          );
          assert.isDefined(deletedWithBinary);
          assert.notEqual(deletedWithBinary, deletedBefore);
          assert.match(deletedWithBinary!, /^100644:000000:[0-9a-f]{7,16}:0{7,16}-[0-9a-f]{16}:D$/);
          assert.isDefined(commitWithBinary);
          assert.notEqual(commitWithBinary, commitBefore);
          assert.match(
            commitWithBinary!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.equal(
            commitWithBinary!.split(":")[3]!.split("-")[0],
            commitBefore!.split(":")[3]!.split("-")[0],
          );
          assert.isDefined(branchWithBinary);
          assert.notEqual(branchWithBinary, branchBefore);
          assert.match(
            branchWithBinary!,
            /^100644:100644:[0-9a-f]{7,16}:[0-9a-f]{7,16}-[0-9a-f]{16}:M$/,
          );
          assert.equal(
            branchWithBinary!.split(":")[3]!.split("-")[0],
            branchBefore!.split(":")[3]!.split("-")[0],
          );
          if (symlinksSupported) {
            const linkWithBinary = yield* readWorktreeFp("typechange.txt");
            assert.isDefined(linkWithBinary);
            assert.notEqual(linkWithBinary, linkBefore);
            assert.match(
              linkWithBinary!,
              /^100644:120000:[0-9a-f]{7,16}:link-[0-9a-f]{16}-[0-9a-f]{16}:T$/,
            );
          }

          // Updating .gitattributes and info/attributes moves the fingerprints again.
          yield* writeTextFile(cwd, ".gitattributes", "* diff=custom\n");
          const stagedWithDiff = yield* readWorktreeFp("staged.txt");
          const commitWithDiff = yield* readCommitFp("committed.txt");
          const branchWithDiff = yield* readBranchFp("committed.txt");
          assert.isDefined(stagedWithDiff);
          assert.notEqual(stagedWithDiff, stagedWithBinary);
          assert.isDefined(commitWithDiff);
          assert.notEqual(commitWithDiff, commitWithBinary);
          assert.isDefined(branchWithDiff);
          assert.notEqual(branchWithDiff, branchWithBinary);

          yield* writeTextFile(cwd, ".git/info/attributes", "*.txt -binary\n");
          const stagedWithInfo = yield* readWorktreeFp("staged.txt");
          const commitWithInfo = yield* readCommitFp("committed.txt");
          const branchWithInfo = yield* readBranchFp("committed.txt");
          assert.isDefined(stagedWithInfo);
          assert.notEqual(stagedWithInfo, stagedWithDiff);
          assert.isDefined(commitWithInfo);
          assert.notEqual(commitWithInfo, commitWithDiff);
          assert.isDefined(branchWithInfo);
          assert.notEqual(branchWithInfo, branchWithDiff);

          // Oversized conversion config omits OID-backed and symlink fingerprints cleanly.
          const configPath = NodePath.join(cwd, ".git", "config");
          const existingConfig = yield* fileSystem.readFileString(configPath);
          const padSection = [
            '[diff "oversized"]',
            ...Array.from(
              { length: 20 },
              (_, index) => `\tkey${String(index).padStart(2, "0")} = ${"x".repeat(8 * 1024)}`,
            ),
          ].join("\n");
          yield* fileSystem.writeFileString(configPath, `${existingConfig}\n${padSection}\n`);
          assert.isUndefined(yield* readWorktreeFp("staged.txt"));
          assert.isUndefined(yield* readWorktreeFp("deleted.txt"));
          assert.isUndefined(yield* readCommitFp("committed.txt"));
          assert.isUndefined(yield* readBranchFp("committed.txt"));
          if (symlinksSupported) {
            assert.isUndefined(yield* readWorktreeFp("typechange.txt"));
          }
        }),
    );

    it.effect("keeps the patch format clients parse when the repository changes it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "diff.noprefix", "true"]);
        yield* git(cwd, ["config", "diff.mnemonicPrefix", "true"]);
        yield* git(cwd, ["config", "diff.suppressBlankEmpty", "true"]);
        yield* git(cwd, ["checkout", "-b", "feature/noprefix"]);
        yield* writeTextFile(cwd, "README.md", "# test\n\ncommitted change\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* git(cwd, ["commit", "-m", "committed change"]);
        yield* writeTextFile(cwd, "README.md", "# test\n\ndirty change\n");
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");

        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
          ignoreWhitespace: false,
        });

        const workingTree = preview.sources.find((source) => source.kind === "working-tree")?.diff;
        const branchRange = preview.sources.find((source) => source.kind === "branch-range")?.diff;
        assert.include(workingTree, "diff --git a/README.md b/README.md");
        assert.include(workingTree, " # test\n \n-committed change\n+dirty change\n");
        assert.include(workingTree, "+++ b/untracked.txt");
        assert.include(branchRange, "diff --git a/README.md b/README.md");
      }),
    );

    it.effect("keeps the review working beside a nested repository with no commits", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["init", "scaffold"]);
        const committed = `${cwd}/committed`;
        yield* (yield* FileSystem.FileSystem).makeDirectory(committed);
        yield* initRepoWithCommit(committed);
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "untracked.txt", "untracked contents\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";

        assert.include(diff, "+# tracked change");
        assert.include(diff, "+untracked contents");
        assert.notInclude(diff, "scaffold");
        assert.include(diff, "diff --git a/committed b/committed");

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 3,
          deletions: 1,
        });
      }),
    );

    // Every pathspec magic starts with ":", which Windows filenames cannot contain.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps untracked filenames with pathspec magic in the review",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, ":(exclude)after.ts", "literal pathspec contents\n");
          yield* writeTextFile(cwd, "ordinary.ts", "ordinary contents\n");
          const indexBefore = yield* git(cwd, ["ls-files", "--stage"]);

          const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
          const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";

          assert.include(diff, "+literal pathspec contents");
          assert.include(diff, "+ordinary contents");
          const scoped = yield* driver.getReviewDiffPreview({
            cwd,
            file: {
              path: ":(exclude)after.ts",
              previousPath: null,
              sourceKind: "working-tree",
            },
          });
          const scopedSource = scoped.sources.find((source) => source.kind === "working-tree")!;
          assert.deepStrictEqual(scopedSource.files, [
            {
              path: ":(exclude)after.ts",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ]);
          assert.include(scopedSource.diff, "+literal pathspec contents");
          assert.notInclude(scopedSource.diff, "ordinary.ts");
          assert.strictEqual(yield* git(cwd, ["ls-files", "--stage"]), indexBefore);
        }),
    );

    // A driver whose Git runs `afterListing` as soon as `ls-files --others` has listed the
    // untracked files, like a build changing its own output while the review reads it.
    const makeDriverChangingAfterListing = (
      afterListing: Effect.Effect<void, PlatformError.PlatformError>,
    ) =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            if (!args.includes("ls-files") || !args.includes("--others")) return handle;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.tap(() => afterListing),
                Effect.orDie,
              ),
            });
          }),
        );
        return yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
      });

    it.effect("keeps the review working when an untracked file vanishes after it is listed", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "screenshot.png", "short-lived\n");
        const driver = yield* makeDriverChangingAfterListing(
          fileSystem.remove(NodePath.join(cwd, "screenshot.png"), { force: true }),
        );

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree");

        assert.include(source?.diff ?? "", "+# tracked change");
        assert.isFalse(source?.truncated);
      }),
    );

    it.effect("marks the review incomplete when a listed untracked file becomes ignored", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", "# tracked change\n");
        yield* writeTextFile(cwd, "build.log", "output\n");
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* makeDriverChangingAfterListing(
          fileSystem.writeFileString(NodePath.join(cwd, ".gitignore"), "build.log\n"),
        );

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree");

        assert.include(source?.diff ?? "", "+# tracked change");
        assert.isTrue(source?.truncated);
      }),
    );

    it.effect("counts no lines in a PDF whose first 8 KB has no NUL byte", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const header = "%PDF-1.4\n" + "1 0 obj << /Type /Catalog >> endobj\n".repeat(250);
        const body = new Uint8Array(4000).map((_, index) => (index % 40 === 39 ? 10 : index % 7));
        yield* (yield* FileSystem.FileSystem).writeFile(
          NodePath.join(cwd, "Watch Later.pdf"),
          new Uint8Array([...new TextEncoder().encode(header), ...body]),
        );

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(
          source.files?.map((file) => [file.path, file.additions, file.deletions]),
          [["Watch Later.pdf", 0, 0]],
        );
        assert.include(source.diff, "Binary files /dev/null and b/Watch Later.pdf differ");
        assert.notInclude(source.diff, "%PDF-1.4");

        yield* git(cwd, ["add", "Watch Later.pdf"]);
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(
          [status.workingTree.insertions, status.workingTree.deletions, status.branchChanges],
          [0, 0, { baseRef: null, insertions: 0, deletions: 0 }],
        );
        const context = yield* driver.prepareCommitContext(cwd);
        assert.notInclude(context?.stagedPatch, "%PDF-1.4");
        assert.include(context?.stagedPatch, "Binary files /dev/null and b/Watch Later.pdf differ");
        yield* git(cwd, ["commit", "-m", "add pdf"]);
        const range = yield* driver.readRangeContext(cwd, "HEAD~1");
        assert.notInclude(range.diffPatch, "%PDF-1.4");
        assert.include(range.diffPatch, "Binary files /dev/null and b/Watch Later.pdf differ");
      }),
    );

    it.effect("reviews untracked files outside the sparse-checkout cone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "excluded/tracked.ts", "tracked\n");
        yield* git(cwd, ["add", "excluded/tracked.ts"]);
        yield* git(cwd, ["commit", "-m", "add excluded directory"]);
        yield* git(cwd, ["sparse-checkout", "set", "--cone", "included"]);
        yield* writeTextFile(cwd, "excluded/new.ts", "outside the cone\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });

        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          {
            path: "excluded/new.ts",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        assert.include(source.diff, "+outside the cone");
      }),
    );

    it.effect("reviews only the untracked file inside a sparse-index cone", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "included/tracked.ts", "inside\n");
        yield* writeTextFile(cwd, "excluded/tracked.ts", "outside\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add sparse directories"]);
        yield* git(cwd, ["sparse-checkout", "set", "--cone", "--sparse-index", "included"]);
        yield* writeTextFile(cwd, "included/new.ts", "inside the cone\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });

        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          {
            path: "included/new.ts",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
      }),
    );

    it.effect("detects an unstaged rename with edits without mutating a split index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "before.ts", "one\ntwo\nthree\nfour\nfive\n");
        yield* git(cwd, ["add", "before.ts"]);
        yield* git(cwd, ["commit", "-m", "add source file"]);
        yield* git(cwd, ["config", "core.splitIndex", "true"]);
        yield* git(cwd, ["config", "splitIndex.sharedIndexExpire", "now"]);
        yield* git(cwd, ["update-index", "--split-index"]);
        const indexPath = yield* git(cwd, ["rev-parse", "--git-path", "index"]);
        const indexHashBefore = yield* git(cwd, ["hash-object", indexPath]);
        const gitDirValue = yield* git(cwd, ["rev-parse", "--git-dir"]);
        const gitDir = pathService.isAbsolute(gitDirValue)
          ? gitDirValue
          : pathService.resolve(cwd, gitDirValue);
        const sharedIndexesBefore = (yield* fileSystem.readDirectory(gitDir))
          .filter((entry) => entry.startsWith("sharedindex."))
          .sort();
        yield* fileSystem.rename(
          pathService.join(cwd, "before.ts"),
          pathService.join(cwd, "after.ts"),
        );
        yield* writeTextFile(cwd, "after.ts", "one\ntwo\nTHREE\nfour\nfive\n");

        const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
        const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";
        const indexHashAfter = yield* git(cwd, ["hash-object", indexPath]);
        const sharedIndexesAfter = (yield* fileSystem.readDirectory(gitDir))
          .filter((entry) => entry.startsWith("sharedindex."))
          .sort();

        const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(source.files, [
          {
            path: "after.ts",
            previousPath: "before.ts",
            changeType: "rename-changed",
            additions: 1,
            deletions: 1,
          },
        ]);
        const scoped = yield* driver.getReviewDiffPreview({
          cwd,
          file: { path: "after.ts", previousPath: "before.ts", sourceKind: "working-tree" },
        });
        const scopedSource = scoped.sources.find((candidate) => candidate.kind === "working-tree")!;
        assert.deepStrictEqual(scopedSource.files, source.files);
        assert.equal(scopedSource.diff, diff);
        assert.include(diff, "rename from before.ts");
        assert.include(diff, "rename to after.ts");
        assert.include(diff, "-three");
        assert.include(diff, "+THREE");
        assert.strictEqual(diff.match(/^diff --git /gm)?.length, 1);
        assert.strictEqual(indexHashAfter, indexHashBefore);
        assert.deepStrictEqual(sharedIndexesAfter, sharedIndexesBefore);
      }),
    );

    it.effect.each(["fails", "exceeds the output limit"] as const)(
      "keeps tracked changes visible when untracked discovery %s",
      (scenario) =>
        Effect.gen(function* () {
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const failingLsFilesSpawner = ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command)) {
              return Effect.die("expected a standard Git command");
            }
            if (command.args[0] !== "ls-files" || command.args[1] !== "--others") {
              return delegate.spawn(command);
            }
            return Effect.succeed(
              scenario === "fails"
                ? makeNonRepositoryHandle()
                : makeSuccessfulHandle("a".repeat(16 * 1024 * 1024 + 1)),
            );
          });
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingLsFilesSpawner),
            Effect.provide(layerServerConfig),
          );
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd).pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
          );
          yield* writeTextFile(cwd, "README.md", "# tracked change\n");

          const preview = yield* driver.getReviewDiffPreview({
            cwd,
            ignoreWhitespace: false,
            metadataOnly: true,
          });
          const diff = preview.sources.find((source) => source.kind === "working-tree")?.diff ?? "";

          const source = preview.sources.find((source) => source.kind === "working-tree")!;
          assert.isUndefined(source.patchesDeferred);
          assert.isUndefined(source.files);
          assert.isTrue(source.truncated);
          assert.include(diff, "-# test");
          assert.include(diff, "+# tracked change");
        }),
    );

    it.effect.each([
      { stagedCopy: false, expected: ["deleted file mode", "-remove me"] },
      { stagedCopy: true, expected: ["rename from removed.txt", "rename to copy.txt"] },
    ])(
      "preserves a staged deletion when the removed path still exists (staged copy: $stagedCopy)",
      ({ stagedCopy, expected }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, "removed.txt", "remove me\n");
          yield* git(cwd, ["add", "removed.txt"]);
          yield* git(cwd, ["commit", "-m", "add removable file"]);
          yield* git(cwd, ["rm", "--cached", "removed.txt"]);
          if (stagedCopy) {
            yield* writeTextFile(cwd, "copy.txt", "remove me\n");
            yield* git(cwd, ["add", "copy.txt"]);
          }

          const preview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
          const source = preview.sources.find((candidate) => candidate.kind === "working-tree")!;
          const [file] = source.files ?? [];
          const single = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            file: { path: file!.path, previousPath: file!.previousPath, sourceKind: source.kind },
          });

          for (const diff of [source.diff, single.sources[0]!.diff]) {
            for (const text of expected) assert.include(diff, text);
            assert.notInclude(diff, "new file mode");
          }
        }),
    );

    it.effect.each([false, true])(
      "keeps the preceding second cached in review previews (split: %s)",
      (splitIndex) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeTextFile(cwd, ".gitattributes", "stable.txt filter=probe\n");
          yield* writeTextFile(cwd, "stable.txt", "unchanged\n");
          yield* writeTextFile(
            cwd,
            ".git/filter.cjs",
            'require("node:fs").appendFileSync(".git/filter-runs", "read\\n"); process.stdin.pipe(process.stdout);',
          );
          yield* git(cwd, ["config", "filter.probe.clean", "node .git/filter.cjs"]);
          yield* fs.utimes(path.join(cwd, "stable.txt"), 1_699_999_999.5, 1_699_999_999.5);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "cache stable file"]);
          if (splitIndex) yield* git(cwd, ["update-index", "--split-index"]);
          const indexPath = path.join(cwd, ".git", "index");
          yield* fs.utimes(indexPath, 1_700_000_000, 1_700_000_000);
          const originalIndex = yield* fs.readFile(indexPath);
          const originalMtime = (yield* fs.stat(indexPath)).mtime;
          yield* writeTextFile(cwd, ".git/filter-runs", "");
          yield* writeTextFile(cwd, "untracked.txt", "new\n");
          const preview = yield* driver.getReviewDiffPreview({ cwd });
          assert.deepStrictEqual(
            preview.sources.find((source) => source.kind === "working-tree")!.files,
            [
              {
                path: "untracked.txt",
                previousPath: null,
                changeType: "new",
                additions: 1,
                deletions: 0,
              },
            ],
          );
          assert.strictEqual(yield* fs.readFileString(path.join(cwd, ".git/filter-runs")), "");
          assert.deepStrictEqual(yield* fs.readFile(indexPath), originalIndex);
          assert.deepStrictEqual((yield* fs.stat(indexPath)).mtime, originalMtime);
        }),
    );

    it.effect.each([
      [1_700_000_000, false],
      [1_700_000_000.9999, false],
      [1_700_000_000, true],
      [1_700_000_000.9999, true],
    ] as const)(
      "preserves same-size edits with a racy review index (%s, split: %s)",
      ([timestamp, splitIndex]) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const filePath = path.join(cwd, "tracked.txt");
          const indexPath = path.join(cwd, ".git", "index");
          yield* git(cwd, ["config", "core.trustctime", "false"]);
          yield* writeTextFile(cwd, "tracked.txt", "before\n");
          yield* fileSystem.utimes(filePath, timestamp, timestamp);
          yield* git(cwd, ["add", "tracked.txt"]);
          yield* git(cwd, ["commit", "-m", "record racy file"]);
          if (splitIndex) yield* git(cwd, ["update-index", "--split-index"]);
          yield* fileSystem.utimes(indexPath, timestamp, timestamp);
          const originalIndex = yield* fileSystem.readFile(indexPath);
          const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
          yield* writeTextFile(cwd, "tracked.txt", "after!\n");
          yield* fileSystem.utimes(filePath, timestamp, timestamp);
          yield* writeTextFile(cwd, "untracked.txt", "new\n");

          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
          assert.deepStrictEqual(dirty.files, [
            {
              path: "tracked.txt",
              previousPath: null,
              changeType: "change",
              additions: 1,
              deletions: 1,
            },
            {
              path: "untracked.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ]);
          assert.include(dirty.diff, "-before");
          assert.include(dirty.diff, "+after!");
          // A clean refresh at an older mtime must not hide an edit restoring that mtime.
          yield* writeTextFile(cwd, "tracked.txt", "before\n");
          yield* fileSystem.utimes(filePath, timestamp - 1, timestamp - 1);
          yield* driver.getReviewDiffPreview({ cwd });
          yield* writeTextFile(cwd, "tracked.txt", "edited\n");
          yield* fileSystem.utimes(filePath, timestamp - 1, timestamp - 1);
          const edited = yield* driver.getReviewDiffPreview({ cwd });
          assert.include(
            edited.sources.find((source) => source.kind === "working-tree")!.diff,
            "+edited",
          );
          assert.deepStrictEqual(yield* fileSystem.readFile(indexPath), originalIndex);
          assert.deepStrictEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
        }),
    );

    it.effect("keeps complete stats for files beyond the combined patch limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const largeContents = "a long line of changed content for the diff preview\n".repeat(4000);
        yield* git(cwd, ["checkout", "-b", "feature/large"]);
        yield* writeTextFile(cwd, "a-large.txt", largeContents);
        yield* writeTextFile(cwd, "z-last.txt", "last file\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "large change"]);
        yield* writeTextFile(cwd, "a-large.txt", largeContents.replaceAll("changed", "updated"));
        yield* writeTextFile(cwd, "z-last.txt", "last file updated\n");
        yield* writeTextFile(cwd, "untracked.txt", largeContents);

        const preview = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        const branch = preview.sources.find((source) => source.kind === "branch-range")!;
        const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
        assert.isTrue(branch.truncated);
        assert.isTrue(dirty.truncated);
        assert.notInclude(branch.diff, "z-last.txt");
        for (const source of [branch, dirty]) {
          const selected = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: source.kind === "working-tree" ? "working-tree" : "branch-range",
          });
          assert.deepStrictEqual(selected.sources, [source]);
          const metadata = (yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            sourceKind: source.kind === "working-tree" ? "working-tree" : "branch-range",
            metadataOnly: true,
          })).sources[0]!;
          assert.deepStrictEqual(metadata.files, source.files);
          assert.isTrue(metadata.patchesDeferred);
          assert.isFalse(metadata.truncated);
          assert.isEmpty(metadata.diff);
          for (const file of source.files ?? []) {
            const individual = yield* driver.getReviewDiffPreview({
              cwd,
              baseRef: initialBranch,
              file: { path: file.path, previousPath: file.previousPath, sourceKind: source.kind },
            });
            const patch = individual.sources.find((candidate) => candidate.kind === source.kind)!;
            assert.isFalse(patch.truncated);
            assert.deepStrictEqual(patch.files, [file]);
            assert.include(patch.diff, `b/${file.path}`);
            assert.isEmpty(
              individual.sources.find((candidate) => candidate.kind !== source.kind)!.diff,
            );
          }
        }

        assert.deepStrictEqual(branch.files, [
          {
            path: "a-large.txt",
            previousPath: null,
            changeType: "new",
            additions: 4000,
            deletions: 0,
          },
          {
            path: "untracked.txt",
            previousPath: null,
            changeType: "new",
            additions: 4000,
            deletions: 0,
          },
          { path: "z-last.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
        ]);
        assert.deepStrictEqual(dirty.files, [
          {
            path: "a-large.txt",
            previousPath: null,
            changeType: "change",
            additions: 4000,
            deletions: 4000,
          },
          {
            path: "untracked.txt",
            previousPath: null,
            changeType: "new",
            additions: 4000,
            deletions: 0,
          },
          {
            path: "z-last.txt",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
        ]);
      }),
    );

    it.effect("preserves renames, unusual paths, modes, and binary statistics", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "mode-only.sh", "echo unchanged\n");
        yield* writeTextFile(cwd, "removed.txt", "removed\n");
        yield* git(cwd, ["add", "mode-only.sh", "removed.txt"]);
        yield* git(cwd, ["commit", "-m", "add executable candidate"]);
        yield* git(cwd, ["checkout", "-b", "feature/paths"]);
        yield* git(cwd, ["mv", "README.md", "renamed.md"]);
        yield* git(cwd, ["rm", "removed.txt"]);
        yield* writeTextFile(cwd, "[literal].txt", "literal\n");
        yield* writeTextFile(cwd, " leading.txt", "whitespace path\n");
        yield* writeTextFile(cwd, "l.txt", "other\n");
        yield* writeTextFile(cwd, "binary.dat", "binary\0data");
        if ((yield* HostProcess.Platform) !== "win32") {
          yield* writeTextFile(cwd, "tab\tand\nnewline.txt", "unusual path\n");
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["update-index", "--chmod=+x", "mode-only.sh"]);
        yield* git(cwd, ["commit", "-m", "rename and add files"]);
        const preview = yield* driver.getReviewDiffPreview({
          cwd,
          baseRef: initialBranch,
        });
        const branch = preview.sources.find((source) => source.kind === "branch-range")!;
        const decodeReviewDiffPreviewInput = Schema.decodeEffect(ReviewDiffPreviewInput);

        for (const path of ["renamed.md", "[literal].txt", " leading.txt", "mode-only.sh"]) {
          const stat = branch.files!.find((file) => file.path === path)!;
          const request = yield* decodeReviewDiffPreviewInput({
            cwd,
            baseRef: initialBranch,
            mergeBase: branch.mergeBase!,
            file: { path, previousPath: stat.previousPath, sourceKind: "branch-range" },
          });
          const result = yield* driver.getReviewDiffPreview(request);
          const scoped = result.sources.find((source) => source.kind === "branch-range")!;
          assert.deepStrictEqual(scoped.files, [stat]);
          assert.notInclude(scoped.diff, "b/l.txt");
          if (path === "renamed.md") assert.include(scoped.diff, "rename from README.md");
          if (path === "mode-only.sh") {
            assert.include(scoped.diff, "old mode 100644");
            assert.include(scoped.diff, "new mode 100755");
          }
        }
        assert.include(branch.diff, "rename from README.md");
        assert.include(branch.diff, "rename to renamed.md");
        assert.deepInclude(branch.files ?? [], {
          path: "renamed.md",
          previousPath: "README.md",
          changeType: "rename-pure",
          additions: 0,
          deletions: 0,
        });
        assert.deepInclude(branch.files ?? [], {
          path: "removed.txt",
          previousPath: null,
          changeType: "deleted",
          additions: 0,
          deletions: 1,
        });
        assert.deepInclude(branch.files ?? [], {
          path: "mode-only.sh",
          previousPath: null,
          changeType: "change",
          additions: 0,
          deletions: 0,
        });
        assert.deepInclude(branch.files ?? [], {
          path: "binary.dat",
          previousPath: null,
          changeType: "new",
          additions: 0,
          deletions: 0,
        });
        if ((yield* HostProcess.Platform) !== "win32") {
          assert.deepInclude(branch.files ?? [], {
            path: "tab\tand\nnewline.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          });
        }
      }),
    );

    it.effect("reports staged and untracked changes before the first commit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        yield* writeTextFile(cwd, "staged.txt", "staged\n");
        yield* git(cwd, ["add", "staged.txt"]);
        yield* writeTextFile(cwd, "untracked.txt", "untracked\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const dirty = preview.sources.find((source) => source.kind === "working-tree")!;
        assert.deepStrictEqual(dirty.files, [
          { path: "staged.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
          {
            path: "untracked.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        assert.include(dirty.diff, "b/staged.txt");
        assert.include(dirty.diff, "b/untracked.txt");
        const single = yield* driver.getReviewDiffPreview({
          cwd,
          sourceKind: "working-tree",
          file: { path: "untracked.txt", previousPath: null, sourceKind: "working-tree" },
        });
        assert.deepStrictEqual(single.sources[0]!.files, dirty.files!.slice(1));
        assert.include(single.sources[0]!.diff, "b/untracked.txt");
      }),
    );

    it.effect("loads full file contents for working-tree diff expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "nested/.keep", "");
        yield* writeTextFile(cwd, "README.md", "# changed\nunchanged context\n");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(pathService.join(cwd, "nested")),
        );

        assert.strictEqual(contents.oldContents, "# test\n");
        assert.strictEqual(contents.newContents, "# changed\nunchanged context\n");

        // A link carrying the file onto a share is refused before anything resolves it.
        using _share = vi
          .mocked(NetworkLinks.networkPathReachedBy)
          .mockImplementation(async (_path, filePath) =>
            filePath === "README.md" ? "\\\\nas\\share\\README.md" : null,
          );
        const error = yield* driver
          .getReviewDiffFileContents(makeReviewDiffFileContentsInput(cwd))
          .pipe(Effect.flip);
        assert.include(error.detail, "resolves outside the review workspace");
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "loads working-tree contents in a repository whose folder name ends in a space",
      () =>
        Effect.gen(function* () {
          const pathService = yield* Path.Path;
          const cwd = pathService.join(yield* makeTmpDir(), "repo ");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(cwd, "app/.keep", "");
          yield* writeTextFile(cwd, "README.md", "# changed\n");

          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(pathService.join(cwd, "app")),
          );

          assert.strictEqual(contents.newContents, "# changed\n");
        }),
    );

    it.effect.each([
      { scenario: "kept", before: "\uFEFFold\n", after: "\uFEFFnew\n" },
      { scenario: "added", before: "same\n", after: "\uFEFFsame\n" },
      { scenario: "removed", before: "\uFEFFsame\n", after: "same\n" },
    ])("preserves byte-order marks in diff expansion when $scenario", ({ before, after }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "README.md", before);
        yield* git(cwd, ["commit", "-am", "write original contents"]);
        yield* writeTextFile(cwd, "README.md", after);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );

        assert.deepStrictEqual(contents, { oldContents: before, newContents: after });
      }),
    );

    it.effect("shows GBK-encoded files as readable text in the review diff and expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const before = "// 初始中文注释\nint a = 1;\n";
        const after = "// 修改后的中文注释\nint a = 2;\n";
        // GBK bytes of `before` and `after`.
        const writeMain = (hex: string) =>
          Effect.sync(() =>
            NodeFS.writeFileSync(NodePath.join(cwd, "main.c"), Buffer.from(hex, "hex")),
          );
        yield* writeMain("2f2f20b3f5cabcd6d0cec4d7a2cacd0a696e742061203d20313b0a");
        yield* git(cwd, ["add", "main.c"]);
        yield* git(cwd, ["commit", "-m", "add GBK file"]);
        yield* writeMain("2f2f20d0deb8c4baf3b5c4d6d0cec4d7a2cacd0a696e742061203d20323b0a");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const diff = preview.sources.map((source) => source.diff).join("\n");
        assert.include(diff, "-// 初始中文注释");
        assert.include(diff, "+// 修改后的中文注释");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, { oldPath: "main.c", newPath: "main.c" }),
        );
        assert.deepStrictEqual(contents, { oldContents: before, newContents: after });
      }),
    );

    // macOS and Windows filesystems reject file names that are not valid UTF-8.
    it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
      "keeps UTF-8 paths intact next to a non-UTF-8 path in NUL-separated output",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          for (const name of ["文档.md", "café.md"]) {
            NodeFS.writeFileSync(NodePath.join(cwd, name), "x\n");
          }
          NodeFS.writeFileSync(
            Buffer.concat([
              Buffer.from(`${cwd}/Gro`),
              Buffer.from([0xf6, 0xdf]),
              Buffer.from("e.c"),
            ]),
            "x\n",
          );
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const result = yield* driver.execute({
            operation: "test.lsFilesOthers",
            cwd,
            args: ["ls-files", "-z", "--others"],
          });
          const paths = result.stdout.split("\0");
          assert.include(paths, "文档.md");
          assert.include(paths, "café.md");
        }),
    );

    it.effect("keeps truncated UTF-8 output as UTF-8 when the cap cuts a character", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const blob = yield* driver.execute({
          operation: "test.hashObject",
          cwd,
          args: ["hash-object", "-w", "--stdin"],
          stdin: "a中文中文\n",
        });

        // "a" + "中" + the first byte of "文": the cap lands inside a UTF-8 character.
        const result = yield* driver.execute({
          operation: "test.catFile",
          cwd,
          args: ["cat-file", "-p", blob.stdout.trim()],
          maxOutputBytes: 5,
          appendTruncationMarker: true,
        });
        assert.isTrue(result.stdoutTruncated);
        assert.strictEqual(result.stdout, "a中\uFFFD");
      }),
    );

    it.effect("shows CP949-encoded Korean files as Korean in the review diff and expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const before = "// 배정번호 주석\nint a = 1;\n";
        const after = "// 건조 담당자 변경\nint a = 2;\n";
        // CP949 bytes of `before` and `after`; most of them are also valid GB18030.
        const writeMain = (hex: string) =>
          Effect.sync(() =>
            NodeFS.writeFileSync(NodePath.join(cwd, "main.c"), Buffer.from(hex, "hex")),
          );
        yield* writeMain("2f2f20b9e8c1a4b9f8c8a320c1d6bcae0a696e742061203d20313b0a");
        yield* git(cwd, ["add", "main.c"]);
        yield* git(cwd, ["commit", "-m", "add CP949 file"]);
        yield* writeMain("2f2f20b0c7c1b620b4e3b4e7c0da20baafb0e60a696e742061203d20323b0a");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const diff = preview.sources.map((source) => source.diff).join("\n");
        assert.include(diff, "-// 배정번호 주석");
        assert.include(diff, "+// 건조 담당자 변경");

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, { oldPath: "main.c", newPath: "main.c" }),
        );
        assert.deepStrictEqual(contents, { oldContents: before, newContents: after });
      }),
    );

    it.effect(
      "keeps short Korean lines of a CP949 file Korean in the review diff and expansion",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const before = '// 사용자 이름\nlabel = "취소";\n';
          const after = '// 사용자 이름\nlabel = "삭제";\n';
          // CP949 bytes of `before` and `after`; alone, each label line also reads as common Chinese.
          const writeMain = (hex: string) =>
            Effect.sync(() =>
              NodeFS.writeFileSync(NodePath.join(cwd, "main.c"), Buffer.from(hex, "hex")),
            );
          yield* writeMain("2f2f20bbe7bfebc0da20c0ccb8a70a6c6162656c203d2022c3ebbcd2223b0a");
          yield* git(cwd, ["add", "main.c"]);
          yield* git(cwd, ["commit", "-m", "add CP949 file"]);
          yield* writeMain("2f2f20bbe7bfebc0da20c0ccb8a70a6c6162656c203d2022bbe8c1a6223b0a");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const diff = preview.sources.map((source) => source.diff).join("\n");
          assert.include(diff, '-label = "취소";');
          assert.include(diff, '+label = "삭제";');

          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, { oldPath: "main.c", newPath: "main.c" }),
          );
          assert.deepStrictEqual(contents, { oldContents: before, newContents: after });
        }),
    );

    it.effect("decodes each side of the review diff in its own legacy encoding", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const write = (hex: string) =>
          Effect.sync(() =>
            NodeFS.writeFileSync(NodePath.join(cwd, "main.txt"), Buffer.from(hex, "hex")),
          );
        // GBK `简体中文说明`, then CP949 `한국어 설명`.
        yield* write("bcf2cce5d6d0cec4cbb5c3f70a");
        yield* git(cwd, ["add", "main.txt"]);
        yield* git(cwd, ["commit", "-m", "add GBK file"]);
        yield* write("c7d1b1b9beee20bcb3b8ed0a");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const diff = preview.sources.map((source) => source.diff).join("\n");
        assert.include(diff, "-简体中文说明");
        assert.include(diff, "+한국어 설명");
      }),
    );

    it.effect("reads a base ref that looks like an option as a revision", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const output = (yield* Path.Path).join(yield* makeTmpDir(), "out");

        yield* driver
          .getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, { baseRef: `--output=${output}` }),
          )
          .pipe(Effect.flip);
        yield* driver.readRangeContext(cwd, `--output=${output}`).pipe(Effect.flip);

        assert.isFalse(yield* fileSystem.exists(`${output}:README.md`));
        assert.isFalse(yield* fileSystem.exists(`${output}..HEAD`));
      }),
    );

    it.effect("reads raw range context regardless of Git display configuration", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["config", "diff.probe.textconv", "touch textconv-ran; echo converted"]);
        yield* git(cwd, ["config", "color.ui", "always"]);
        yield* git(cwd, ["config", "diff.relative", "true"]);
        yield* git(cwd, ["config", "log.decorate", "short"]);
        yield* git(cwd, ["checkout", "-b", "feature/range"]);
        yield* writeTextFile(cwd, ".gitattributes", "*.doc diff=probe\n");
        yield* writeTextFile(cwd, "notes.doc", "source line\n");
        yield* writeTextFile(cwd, "plain.txt", "plain line\n");
        yield* writeTextFile(cwd, "binary.dat", "binary\0data");
        yield* git(cwd, ["add", "."]);
        const signingKey = `${yield* makeTmpDir("git-vcs-driver-signing-key-")}/key`;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const keygen = ChildProcess.make("ssh-keygen", [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-f",
          signingKey,
        ]);
        assert.equal(Number(yield* spawner.exitCode(keygen)), 0);
        yield* git(cwd, ["config", "gpg.format", "ssh"]);
        // A global signer such as 1Password's cannot use the fixture's generated key.
        yield* git(cwd, ["config", "gpg.ssh.program", "ssh-keygen"]);
        yield* git(cwd, ["config", "user.signingkey", `${signingKey}.pub`]);
        yield* git(cwd, ["config", "log.showSignature", "true"]);
        yield* git(cwd, ["commit", "-S", "-m", "range files"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const projectCwd = `${cwd}/app`;
        yield* fileSystem.makeDirectory(projectCwd);

        const context = yield* driver.readRangeContext(projectCwd, initialBranch);

        assert.match(context.commitSummary.trim(), /^[a-f0-9]+ range files$/);
        assert.include(context.diffPatch, "+source line");
        assert.notInclude(context.diffPatch, "converted");
        assert.include(context.diffPatch, "+plain line");
        assert.include(context.diffPatch, "Binary files /dev/null and b/binary.dat differ");
        assert.include(context.diffSummary, "notes.doc");
        for (const output of [context.commitSummary, context.diffSummary, context.diffPatch]) {
          assert.notInclude(output, "\u001b[");
        }
        assert.isFalse(yield* fileSystem.exists(`${cwd}/textconv-ran`));

        yield* writeTextFile(cwd, "notes.doc", "updated source line\n");
        const staged = yield* driver.prepareCommitContext(projectCwd, ["notes.doc"]);
        assert.include(staged?.stagedPatch ?? "", "+updated source line");
        assert.notInclude(staged?.stagedPatch ?? "", "converted");
        assert.notInclude(staged?.stagedPatch ?? "", "\u001b[");
        assert.include(staged?.stagedSummary ?? "", "notes.doc");
        assert.isFalse(yield* fileSystem.exists(`${cwd}/textconv-ran`));
      }),
    );

    it.effect("loads new and deleted files without reading their missing side", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        yield* writeTextFile(cwd, "added.ts", "export const added = true;\n");
        yield* fileSystem.remove(pathService.join(cwd, "README.md"));

        const [added, deleted] = yield* Effect.all([
          driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              changeType: "new",
              oldPath: "added.ts",
              newPath: "added.ts",
            }),
          ),
          driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, { changeType: "deleted" }),
          ),
        ]);

        assert.deepStrictEqual(added, {
          oldContents: "",
          newContents: "export const added = true;\n",
        });
        assert.deepStrictEqual(deleted, {
          oldContents: "# test\n",
          newContents: "",
        });
      }),
    );

    it.effect("loads merge-base and disk contents for Changes expansion", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/context"]);
        yield* writeTextFile(cwd, "README.md", "# branch change\nunchanged context\n");
        yield* git(cwd, ["add", "README.md"]);
        yield* git(cwd, ["commit", "-m", "change readme"]);
        yield* writeTextFile(cwd, "README.md", "# dirty change\nunchanged context\n");
        const preview = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        const { mergeBase } = preview.sources.find((source) => source.kind === "branch-range")!;
        // A base moved after the patch read must not change the expanded context.
        yield* git(cwd, ["branch", "-f", initialBranch, "HEAD"]);

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, {
            sourceKind: "branch-range",
            baseRef: initialBranch,
            headRef: "feature/context",
            ...(mergeBase === undefined ? {} : { mergeBase }),
          }),
        );

        assert.strictEqual(contents.oldContents, "# test\n");
        assert.strictEqual(contents.newContents, "# dirty change\nunchanged context\n");
      }),
    );

    it.effect("loads working-tree contents as Git diffs them under the ident attribute", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const filePath = (yield* Path.Path).join(cwd, "README.md");
        const committed = "$Id$\nfirst\nsecond\n";
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident\n");
        yield* writeTextFile(cwd, "README.md", committed);
        yield* writeTextFile(cwd, "PLAIN.md", "plain\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "add ident keyword"]);
        // Checkout smudges the keyword to `$Id: <blob> $`.
        yield* fileSystem.remove(filePath);
        yield* git(cwd, ["checkout-index", "--force", "README.md"]);
        const smudged = yield* fileSystem.readFileString(filePath);
        assert.match(smudged, /^\$Id: [0-9a-f]{40} \$\n/);
        yield* writeTextFile(cwd, "README.md", smudged.replace("first", "edited"));
        yield* writeTextFile(cwd, "PLAIN.md", "$Id: literal $\n");
        const disk = yield* fileSystem.readFile(filePath);

        const contents = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        const plain = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd, { oldPath: "PLAIN.md", newPath: "PLAIN.md" }),
        );

        assert.deepStrictEqual(contents, {
          oldContents: committed,
          newContents: "$Id$\nedited\nsecond\n",
        });
        assert.strictEqual(plain.newContents, "$Id: literal $\n");
        yield* writeTextFile(cwd, "README.md", "$Id: x $Id: y $\n");
        const sharedDollar = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        assert.strictEqual(sharedDollar.newContents, "$Id$Id: y $\n");
        yield* git(cwd, ["config", "filter.unrelated.clean", "touch filter-ran; cat"]);
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident text eol=lf\n");
        yield* writeTextFile(
          cwd,
          "README.md",
          smudged.replace("first", "edited").replaceAll("\n", "\r\n"),
        );
        const crlf = yield* driver.getReviewDiffFileContents(makeReviewDiffFileContentsInput(cwd));
        assert.strictEqual(crlf.newContents, "$Id$\r\nedited\r\nsecond\r\n");
        yield* fileSystem.writeFile(filePath, disk);
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident=set\n");
        const literal = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        assert.strictEqual(literal.newContents, smudged.replace("first", "edited"));
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident filter=probe\n");
        yield* git(cwd, ["config", "filter.probe.clean", "touch filter-ran; cat"]);
        const filtered = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        assert.strictEqual(filtered.newContents, literal.newContents);
        yield* writeTextFile(cwd, ".gitattributes", "README.md ident filter=unspecified\n");
        yield* git(cwd, ["config", "filter.unspecified.clean", "touch filter-ran; cat"]);
        const reservedFilter = yield* driver.getReviewDiffFileContents(
          makeReviewDiffFileContentsInput(cwd),
        );
        assert.strictEqual(reservedFilter.newContents, literal.newContents);
        assert.isFalse(yield* fileSystem.exists((yield* Path.Path).join(cwd, "filter-ran")));
        assert.deepStrictEqual(yield* fileSystem.readFile(filePath), disk);
      }),
    );

    it.effect("Changes combines commits, uncommitted edits, and untracked files", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const sourceFiles = (
          preview: ReviewDiffPreviewResult,
          kind: "working-tree" | "branch-range",
        ) => preview.sources.find((source) => source.kind === kind)!.files;
        yield* git(cwd, ["checkout", "-b", "feature/combined"]);
        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\n");
        yield* git(cwd, ["commit", "-am", "commit edit"]);

        const clean = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        assert.deepStrictEqual(sourceFiles(clean, "working-tree"), []);
        assert.deepStrictEqual(sourceFiles(clean, "branch-range"), [
          {
            path: "README.md",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 0,
          },
        ]);

        yield* writeTextFile(cwd, "README.md", "# test\ncommitted\ndirty\n");
        yield* writeTextFile(cwd, "new.txt", "new\n");
        const dirty = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        const changes = dirty.sources.find((source) => source.kind === "branch-range")!;
        assert.deepStrictEqual(changes.files, [
          {
            path: "README.md",
            previousPath: null,
            changeType: "change",
            additions: 2,
            deletions: 0,
          },
          { path: "new.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
        ]);
        assert.strictEqual(changes.diff.match(/^diff --git a\/README\.md /gm)?.length, 1);
        assert.include(changes.diff, "+dirty");
        assert.deepStrictEqual(sourceFiles(dirty, "working-tree"), [
          {
            path: "README.md",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 0,
          },
          { path: "new.txt", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
        ]);

        // Reads reuse a refreshed copy of the index, which staging must replace.
        yield* git(cwd, ["add", "new.txt"]);
        yield* writeTextFile(cwd, "later.txt", "later\n");
        const staged = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        assert.deepStrictEqual(
          sourceFiles(staged, "branch-range")?.map((file) => file.path),
          ["README.md", "later.txt", "new.txt"],
        );
      }),
    );

    it.effect("Changes on the default branch compares with its remote copy", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* writeTextFile(cwd, "unpushed.txt", "unpushed\n");
        yield* git(cwd, ["add", "unpushed.txt"]);
        yield* git(cwd, ["commit", "-m", "unpushed"]);

        const local = yield* driver.getReviewDiffPreview({ cwd });
        const localChanges = local.sources.find((source) => source.kind === "branch-range")!;
        assert.isNull(localChanges.baseRef);
        assert.deepStrictEqual(localChanges.files, []);

        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD~1:refs/heads/main"]);
        yield* git(cwd, ["fetch", "origin"]);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.strictEqual(changes.baseRef, "origin/main");
        assert.deepStrictEqual(changes.files, [
          {
            path: "unpushed.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
      }),
    );

    it.effect("honors configured remote-qualified bases for Changes and ahead counts", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fork = yield* makeTmpDir();
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(fork, ["init", "--bare"]);
        yield* git(upstream, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", upstream]);
        yield* git(cwd, ["remote", "add", "canonical/team", upstream]);
        yield* git(cwd, ["push", "origin", "main"]);
        yield* writeTextFile(cwd, "upstream.txt", "unrelated upstream work\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "upstream work"]);
        yield* git(cwd, ["push", "upstream", "main"]);
        yield* git(cwd, ["fetch", "canonical/team"]);
        yield* git(cwd, ["branch", "release/v2"]);
        yield* git(cwd, ["checkout", "-b", "feature/configured-base"]);
        yield* writeTextFile(cwd, "feature.txt", "intended branch change\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature work"]);

        for (const baseRef of ["upstream/main", "canonical/team/main", "release/v2"]) {
          yield* git(cwd, ["config", "branch.feature/configured-base.gh-merge-base", baseRef]);
          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(status.branchChanges, { baseRef, insertions: 1, deletions: 0 });
          assert.strictEqual(status.aheadCount, 1);
          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const changes = preview.sources.find((source) => source.kind === "branch-range")!;
          assert.strictEqual(changes.baseRef, baseRef);
          assert.deepStrictEqual(changes.files, [
            {
              path: "feature.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ]);
        }

        for (const baseRef of ["origin/main", "upstream/missing", "main"]) {
          yield* git(cwd, ["config", "branch.feature/configured-base.gh-merge-base", baseRef]);
          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(status.branchChanges, {
            baseRef: "origin/main",
            insertions: 2,
            deletions: 0,
          });
          assert.strictEqual(status.aheadCount, 2);
        }

        yield* git(cwd, [
          "config",
          "branch.feature/configured-base.gh-merge-base",
          "refs/remotes/upstream/main",
        ]);
        yield* writeTextFile(cwd, "upstream.txt", "feature edits upstream file\n");
        for (const shadowRef of ["refs/heads/upstream/main", "refs/tags/upstream/main"]) {
          yield* git(cwd, ["update-ref", shadowRef, "HEAD~2"]);
          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(status.branchChanges, {
            baseRef: "refs/remotes/upstream/main",
            insertions: 2,
            deletions: 1,
          });
          assert.strictEqual(status.aheadCount, 1);
          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const changes = preview.sources.find((source) => source.kind === "branch-range")!;
          assert.strictEqual(changes.baseRef, "refs/remotes/upstream/main");
          assert.deepStrictEqual(changes.files, [
            {
              path: "feature.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
            {
              path: "upstream.txt",
              previousPath: null,
              changeType: "change",
              additions: 1,
              deletions: 1,
            },
          ]);
          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              sourceKind: "branch-range",
              baseRef: changes.baseRef,
              headRef: "feature/configured-base",
              oldPath: "upstream.txt",
              newPath: "upstream.txt",
            }),
          );
          assert.deepStrictEqual(contents, {
            oldContents: "unrelated upstream work\n",
            newContents: "feature edits upstream file\n",
          });
          yield* git(cwd, ["update-ref", "-d", shadowRef]);
        }
      }),
    );

    it.effect("compares a plain recorded base with the remote that base branch tracks", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fork = yield* makeTmpDir();
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(fork, ["init", "--bare"]);
        yield* git(upstream, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", upstream]);
        yield* git(cwd, ["push", "origin", "main"]);
        yield* writeTextFile(cwd, "upstream.txt", "unrelated upstream work\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "upstream work"]);
        yield* git(cwd, ["push", "-u", "upstream", "main"]);
        yield* git(cwd, ["checkout", "-b", "feature/from-local-main"]);
        yield* git(cwd, ["config", "branch.feature/from-local-main.oni-merge-base", "main"]);
        yield* writeTextFile(cwd, "feature.txt", "intended branch change\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature work"]);

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "upstream/main",
          insertions: 1,
          deletions: 0,
        });
        assert.strictEqual(status.aheadCount, 1);
        const preview = yield* driver.getReviewDiffPreview({ cwd });
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.strictEqual(changes.baseRef, "upstream/main");
        assert.deepStrictEqual(
          changes.files?.map((file) => file.path),
          ["feature.txt"],
        );
      }),
    );

    it.effect("does not guess a Changes base for a branch renamed during the status read", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fork = yield* makeTmpDir();
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(fork, ["init", "--bare"]);
        yield* git(upstream, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fork]);
        yield* git(cwd, ["remote", "add", "upstream", upstream]);
        yield* git(cwd, ["push", "origin", "main"]);
        yield* writeTextFile(cwd, "upstream.txt", "work missing from the fork\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "upstream work"]);
        yield* git(cwd, ["push", "upstream", "main"]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* git(cwd, ["fetch", "upstream"]);
        yield* git(cwd, ["checkout", "-b", "onicode/temporary"]);
        yield* git(cwd, ["config", "branch.onicode/temporary.oni-merge-base", "main"]);
        yield* git(cwd, [
          "config",
          "branch.onicode/temporary.oni-merge-base-ref",
          "refs/remotes/upstream/main",
        ]);
        yield* writeTextFile(cwd, "feature.txt", "thread work\n");

        const outer = yield* GitVcsDriver.GitVcsDriver;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const renameClaimed = yield* Ref.make(false);
        const renamed = yield* Deferred.make<void>();
        // Rename after `git status` has read HEAD, as the thread launcher does after the first turn.
        // Base config reads start only after status completes; hold every one until the rename lands.
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args[0] === "config" &&
              !command.args.includes("status.showUntrackedFiles")
            ) {
              if (!(yield* Ref.getAndSet(renameClaimed, true))) {
                yield* git(cwd, ["branch", "-m", "onicode/temporary", "feature/named"]).pipe(
                  Effect.provideService(GitVcsDriver.GitVcsDriver, outer),
                  Effect.orDie,
                );
                yield* Deferred.succeed(renamed, undefined);
              }
              yield* Deferred.await(renamed);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

        assert.strictEqual(status.branch, "onicode/temporary");
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 1,
          deletions: 0,
        });
      }),
    );

    it.effect("keeps local branch bases consistent when tags share their names", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        const initialCommit = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["update-ref", "refs/tags/main", initialCommit]);
        yield* git(cwd, ["update-ref", "refs/tags/release/v2", initialCommit]);
        yield* writeTextFile(cwd, "README.md", "# test\nbase work\n");
        yield* git(cwd, ["commit", "-am", "base work"]);
        yield* git(cwd, ["branch", "release/v2", "HEAD"]);
        yield* git(cwd, ["checkout", "-b", "feature/local-base", "HEAD"]);
        yield* writeTextFile(cwd, "README.md", "# test\nbase work\nfeature work\n");
        yield* git(cwd, ["commit", "-am", "feature work"]);

        for (const configuredBase of [undefined, "main", "release/v2"]) {
          if (configuredBase !== undefined) {
            yield* git(cwd, ["config", "branch.feature/local-base.gh-merge-base", configuredBase]);
          }
          const baseRef = configuredBase ?? "main";
          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(status.branchChanges, { baseRef, insertions: 1, deletions: 0 });
          assert.strictEqual(status.aheadCount, 1);
          const preview = yield* driver.getReviewDiffPreview({ cwd });
          const changes = preview.sources.find((source) => source.kind === "branch-range")!;
          assert.strictEqual(changes.baseRef, baseRef);
          assert.deepStrictEqual(changes.files, [
            {
              path: "README.md",
              previousPath: null,
              changeType: "change",
              additions: 1,
              deletions: 0,
            },
          ]);
          const scoped = yield* driver.getReviewDiffPreview({
            cwd,
            baseRef,
            file: { path: "README.md", previousPath: null, sourceKind: "branch-range" },
          });
          const scopedChanges = scoped.sources.find((source) => source.kind === "branch-range")!;
          assert.deepStrictEqual(scopedChanges.files, changes.files);
          assert.strictEqual(scopedChanges.diff, changes.diff);
          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              sourceKind: "branch-range",
              baseRef: changes.baseRef,
              headRef: "feature/local-base",
            }),
          );
          assert.deepStrictEqual(contents, {
            oldContents: "# test\nbase work\n",
            newContents: "# test\nbase work\nfeature work\n",
          });
        }

        for (const baseRef of ["refs/tags/main", initialCommit, "HEAD~2"]) {
          const contents = yield* driver.getReviewDiffFileContents(
            makeReviewDiffFileContentsInput(cwd, {
              sourceKind: "branch-range",
              baseRef,
              headRef: "feature/local-base",
            }),
          );
          assert.strictEqual(contents.oldContents, "# test\n");
        }
      }),
    );

    it.effect("Changes accepts an explicit base on a detached HEAD and rejects a bad one", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "--detach"]);
        yield* writeTextFile(cwd, "detached.txt", "detached\n");
        yield* git(cwd, ["add", "detached.txt"]);
        yield* git(cwd, ["commit", "-m", "detached work"]);

        const explicit = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
        assert.deepStrictEqual(
          explicit.sources.find((source) => source.kind === "branch-range")!.files,
          [
            {
              path: "detached.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ],
        );
        const implicit = yield* driver.getReviewDiffPreview({ cwd });
        assert.deepStrictEqual(
          implicit.sources.find((source) => source.kind === "branch-range")!.files,
          [],
        );
        const error = yield* driver
          .getReviewDiffPreview({ cwd, baseRef: "missing-base" })
          .pipe(Effect.flip);
        assert.strictEqual(error.operation, "GitVcsDriver.resolveReviewMergeBase");
      }),
    );

    it.effect("Changes compares with the empty tree before the first commit", () =>
      Effect.gen(function* () {
        const upstream = yield* makeTmpDir();
        yield* initRepoWithCommit(upstream);
        yield* git(upstream, ["branch", "-M", "main"]);
        const cwd = yield* makeTmpDir();
        // The unborn-HEAD fallback matches English stderr.
        const headDiffLocales: Array<CommandLine.Word | undefined> = [];
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) => {
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("--numstat") &&
            command.args.includes("HEAD")
          ) {
            headDiffLocales.push(command.options.env?.LANGUAGE);
          }
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["remote", "add", "origin", upstream]);
        yield* git(cwd, ["fetch", "origin"]);
        yield* writeTextFile(cwd, "new.txt", "one\ntwo\n");

        const hostEnv = yield* HostProcess.Environment;
        const german = Effect.provideService(HostProcess.Environment, {
          ...hostEnv,
          LANGUAGE: "de",
        });

        const preview = yield* driver.getReviewDiffPreview({ cwd }).pipe(german);
        const changes = preview.sources.find((source) => source.kind === "branch-range")!;
        assert.isNull(changes.baseRef);
        assert.deepStrictEqual(changes.files, [
          { path: "new.txt", previousPath: null, changeType: "new", additions: 2, deletions: 0 },
        ]);
        // The preview pins the empty tree, so only the status read diffs the unborn HEAD.
        assert.deepStrictEqual(headDiffLocales, []);
        const status = yield* driver
          .statusDetailsLocal(cwd, { includeBranchChanges: true })
          .pipe(german);
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 2,
          deletions: 0,
        });
        assert.isNotEmpty(headDiffLocales);
        assert.deepStrictEqual(new Set(headDiffLocales), new Set(["C"]));

        // HEAD born between the two passes resolves the base again, not the empty tree.
        const tracked = yield* driver.getReviewDiffPreview({ cwd, trackedOnly: true });
        yield* git(cwd, ["reset", "origin/main"]);
        const completed = yield* driver.getReviewDiffPreview({
          cwd,
          completionToken: tracked.completionToken!,
        });
        assert.deepStrictEqual(
          completed.sources,
          (yield* driver.getReviewDiffPreview({ cwd })).sources,
        );
      }),
    );

    it.effect("Changes does not show newer base commits as deletions", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["checkout", "-b", "feature/rebased"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        yield* git(cwd, ["commit", "-m", "feature work"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
        yield* git(cwd, ["add", "upstream.txt"]);
        yield* git(cwd, ["commit", "-m", "base moves"]);
        yield* git(cwd, ["checkout", "feature/rebased"]);

        for (const rebase of [false, true]) {
          if (rebase) yield* git(cwd, ["rebase", initialBranch]);
          const preview = yield* driver.getReviewDiffPreview({ cwd, baseRef: initialBranch });
          assert.deepStrictEqual(
            preview.sources.find((source) => source.kind === "branch-range")!.files,
            [
              {
                path: "feature.txt",
                previousPath: null,
                changeType: "new",
                additions: 1,
                deletions: 0,
              },
            ],
          );
        }
      }),
    );
  });
});

describe("Windows long path configuration", () => {
  const readGitConfig = Effect.fn("readGitConfig")(function* (
    platform: NodeJS.Platform,
    key: string,
  ) {
    const layer = GitVcsDriver.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
    );
    return yield* Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir("git-longpath-test-");
      const result = yield* driver.execute({
        operation: "GitVcsDriverTest.readGitConfig",
        cwd,
        args: ["config", "--get", key],
        env: {
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "user.name",
          GIT_CONFIG_VALUE_0: "inherited-name",
          GIT_CONFIG_KEY_1: "core.longpaths",
          GIT_CONFIG_VALUE_1: "false",
          GIT_CONFIG_KEY_2: "user.name",
          GIT_CONFIG_VALUE_2: "outside-count",
        },
      });
      return result.stdout.trim();
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("enables long paths for every Git command on Windows", () =>
    Effect.gen(function* () {
      assert.equal(yield* readGitConfig("win32", "core.longpaths"), "true");
      assert.equal(yield* readGitConfig("win32", "user.name"), "inherited-name");
    }),
  );

  // regression: #14917 Windows worktrees with long paths failed or stranded
});

it.layer(layerTest)("branch change totals after a failed read", (it) => {
  it.effect("do not list untracked files again on every status read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir("git-untracked-totals-");
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "-M", "main"]);
      yield* git(cwd, ["checkout", "-b", "topic"]);
      const many = path.join(cwd, "many");
      yield* fs.makeDirectory(many);
      yield* Effect.forEach(
        Array.from({ length: 5_001 }, (_, index) => index),
        (index) => fs.writeFileString(path.join(many, `file-${index}`), ""),
        { concurrency: 64, discard: true },
      );

      let mergeBases = 0;
      let listings = 0;
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("merge-base"))
            mergeBases++;
          if (
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("ls-files") &&
            command.args.includes("--others")
          )
            listings++;
          return delegate.spawn(command);
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const read = driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      assert.strictEqual((yield* read).branchChanges, undefined, "too many files to count");
      assert.strictEqual(listings, 1);
      assert.strictEqual(mergeBases, 1);
      yield* read;
      yield* writeTextFile(cwd, "notes.txt", "one\n");
      yield* read;
      assert.strictEqual(listings, 1, "the failed listing is not repeated within the backoff");
      assert.strictEqual(mergeBases, 1, "the retry delay also skips merge-base resolution");

      yield* TestClock.adjust("1 minute");
      yield* read;
      assert.strictEqual(listings, 2, "it is retried once the backoff passes");
      yield* TestClock.adjust("1 minute");
      yield* read;
      assert.strictEqual(listings, 2, "and the next backoff is longer");

      // A change at the untracked-roots level scans again at once and counts again.
      yield* fs.remove(many, { recursive: true });
      yield* writeTextFile(cwd, "notes.txt", "one\ntwo\n");
      const status = yield* read;
      assert.strictEqual(listings, 3);
      assert.deepStrictEqual(status.branchChanges, {
        baseRef: "main",
        insertions: 2,
        deletions: 0,
      });
    }),
  );

  it.effect("back off a timed-out branch diff until it expires or HEAD moves", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir("git-branch-totals-timeout-");
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["branch", "-M", "main"]);
      const mainBase = (yield* git(cwd, ["rev-parse", "main"])).trim();
      yield* git(cwd, ["checkout", "-b", "feature"]);
      yield* writeTextFile(cwd, "feature.txt", "one\n");
      yield* git(cwd, ["add", "feature.txt"]);
      yield* git(cwd, ["commit", "-m", "feature"]);

      let diffs = 0;
      let hang = true;
      const diffStarted = yield* Queue.unbounded<void>();
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          // Status diffs the working tree against pinned HEAD; the branch totals diff the merge base.
          if (
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("diff-index") ||
            !command.args.includes(mainBase)
          ) {
            return delegate.spawn(command);
          }
          diffs++;
          if (!hang) return delegate.spawn(command);
          return Queue.offer(diffStarted, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                ...makeSuccessfulHandle(""),
                isRunning: Effect.succeed(true),
                exitCode: Effect.never,
              }),
            ),
          );
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const read = driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      const first = yield* read.pipe(Effect.forkChild);
      yield* Queue.take(diffStarted);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Fiber.join(first)).branchChanges, undefined);
      assert.strictEqual(diffs, 1);
      assert.strictEqual((yield* read).branchChanges, undefined);
      assert.strictEqual(diffs, 1, "the same HEAD and base are not diffed within the backoff");

      hang = false;
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual((yield* read).branchChanges, {
        baseRef: "main",
        insertions: 1,
        deletions: 0,
      });
      assert.strictEqual(diffs, 2, "it is retried once the backoff passes");

      hang = true;
      const again = yield* read.pipe(Effect.forkChild);
      yield* Queue.take(diffStarted);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(again);
      yield* read;
      assert.strictEqual(diffs, 3);

      hang = false;
      yield* writeTextFile(cwd, "feature.txt", "one\ntwo\n");
      yield* git(cwd, ["commit", "-am", "more"]);
      const status = yield* read;
      assert.strictEqual(diffs, 4, "a new HEAD diffs again within the backoff");
      assert.deepStrictEqual(status.branchChanges, {
        baseRef: "main",
        insertions: 2,
        deletions: 0,
      });
    }),
  );

  const failTotalsThenRemoveFolder = Effect.fn("failTotalsThenRemoveFolder")(function* (
    refreshWithTotals: boolean,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* makeTmpDir("git-untracked-totals-return-");
    yield* initRepoWithCommit(cwd);
    const many = path.join(cwd, "many");
    yield* fs.makeDirectory(many);
    yield* Effect.forEach(
      Array.from({ length: 5_001 }, (_, index) => index),
      (index) => fs.writeFileString(path.join(many, `file-${index}`), ""),
      { concurrency: 64, discard: true },
    );
    const driver = yield* makeGitVcsDriverCore().pipe(Effect.provide(layerServerConfig));
    const read = driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
    assert.strictEqual((yield* read).branchChanges, undefined, "too many files to count");

    yield* fs.remove(many, { recursive: true });
    yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: refreshWithTotals });

    yield* fs.makeDirectory(many);
    yield* writeTextFile(cwd, "many/notes.txt", "one\ntwo\n");
    return (yield* read).branchChanges;
  });

  it.effect("count a folder that returns after a status refresh without totals", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* failTotalsThenRemoveFolder(false), {
        baseRef: null,
        insertions: 2,
        deletions: 0,
      });
    }),
  );

  it.effect("count a folder that returns after a status refresh with totals", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* failTotalsThenRemoveFolder(true), {
        baseRef: null,
        insertions: 2,
        deletions: 0,
      });
    }),
  );

  it.effect("count a folder that returns while an older listing was still finishing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir("git-untracked-totals-late-");
      yield* initRepoWithCommit(cwd);
      const many = path.join(cwd, "many");
      yield* fs.makeDirectory(many);
      yield* Effect.forEach(
        Array.from({ length: 5_001 }, (_, index) => index),
        (index) => fs.writeFileString(path.join(many, `file-${index}`), ""),
        { concurrency: 64, discard: true },
      );

      let listings = 0;
      const listingFinished = yield* Deferred.make<void>();
      const releaseListing = yield* Deferred.make<void>();
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          if (
            !ChildProcess.isStandardCommand(command) ||
            !command.args.includes("ls-files") ||
            !command.args.includes("--others")
          )
            return handle;
          listings++;
          if (listings > 1) return handle;
          // Hold the listing only after Git exits: once spawned, Git may still be reading the
          // folder the test removes next.
          return ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: handle.exitCode.pipe(
              Effect.tap(() => Deferred.succeed(listingFinished, undefined)),
              Effect.tap(() => Deferred.await(releaseListing)),
            ),
          });
        }),
      );
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const read = driver.statusDetailsLocal(cwd, { includeBranchChanges: true });

      const first = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(listingFinished);
      yield* fs.remove(many, { recursive: true });
      const refreshed = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: false });
      assert.strictEqual(refreshed.hasWorkingTreeChanges, false);
      // The folder returns alongside another root before the old listing fails.
      yield* fs.makeDirectory(many);
      yield* writeTextFile(cwd, "many/notes.txt", "one\ntwo\n");
      yield* writeTextFile(cwd, "other.txt", "one\n");
      yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: false });
      yield* Deferred.succeed(releaseListing, undefined);
      assert.strictEqual((yield* Fiber.join(first)).branchChanges, undefined);

      const status = yield* read;
      assert.strictEqual(listings, 2, "the returning folder is listed again");
      assert.deepStrictEqual(status.branchChanges, { baseRef: null, insertions: 3, deletions: 0 });
    }),
  );
});

it.effect("reads the current default branch for remote status in the upstream lookup", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          spawnedArgs.push(command.args.map(String));
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(layerServerConfig),
      );
      const remoteDir = yield* makeTmpDir();
      yield* git(remoteDir, ["init", "--bare", "--initial-branch=main"]);
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", remoteDir]);
      yield* git(cwd, ["push", "-u", "origin", "HEAD:main"]);
      yield* git(cwd, ["push", "origin", "HEAD:next"]);
      yield* git(cwd, ["remote", "set-head", "origin", "main"]);
      const readRemote = driver.statusDetailsRemote(cwd, { refreshUpstream: false });
      const originHeadSpawns = () =>
        spawnedArgs
          .filter((args) => args.includes("refs/remotes/origin/HEAD"))
          .map((args) => args.some((arg) => arg.endsWith("@{upstream}")));

      yield* driver.statusDetailsLocal(cwd);
      spawnedArgs.length = 0;
      const first = yield* readRemote;
      assert.strictEqual(first.defaultBranch, "main");
      assert.strictEqual(first.upstreamRef, "origin/main");
      assert.deepStrictEqual(originHeadSpawns(), [true], "read with the upstream, not alone");

      // Local status still holds `main`; a remote read must not.
      yield* git(cwd, ["remote", "set-head", "origin", "next"]);
      assert.strictEqual((yield* readRemote).defaultBranch, "next");

      yield* git(cwd, ["remote", "set-head", "origin", "--delete"]);
      spawnedArgs.length = 0;
      const withoutRemoteHead = yield* readRemote;
      assert.strictEqual(withoutRemoteHead.defaultBranch, null);
      assert.strictEqual(withoutRemoteHead.upstreamRef, "origin/main");
      assert.deepStrictEqual(originHeadSpawns(), [true]);

      yield* git(cwd, ["remote", "set-head", "origin", "next"]);
      yield* git(cwd, ["checkout", "-b", "no-upstream"]);
      const withoutUpstream = yield* readRemote;
      assert.strictEqual(withoutUpstream.upstreamRef, null);
      assert.strictEqual(withoutUpstream.defaultBranch, "next");

      yield* git(cwd, ["remote", "rename", "origin", "upstream"]);
      yield* git(cwd, ["checkout", "-"]);
      const renamed = yield* readRemote;
      assert.strictEqual(renamed.upstreamRef, "upstream/main");
      assert.strictEqual(renamed.defaultBranch, "next");
    }),
  ).pipe(Effect.provide(layerTest)),
);
