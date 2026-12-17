// oxlint-disable effecttsgo/node-builtin-import -- fixtures create symlinks and search targets directly on disk
import * as NodeFSP from "node:fs/promises";
import { FileFinder, type GrepResult, type WatchEvent } from "@ff-labs/fff-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import { resolveLinkTarget } from "./linkTargets.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, stat: vi.fn(actual.stat), realpath: vi.fn(actual.realpath) };
});

const testLayer = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

afterEach(() => {
  vi.restoreAllMocks();
});

it.live("keeps leading file filters in case-insensitive regex searches", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-search-regex-filters-" });
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.makeDirectory(path.join(cwd, "other"));
    yield* fileSystem.writeFileString(path.join(cwd, "src/app.ts"), "HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "src/api.ts"), "fetch('/API/Users')\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.ts"), "HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.js"), "HELLO\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string) =>
      searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      });
    const paths = (query: string) =>
      search(query).pipe(
        Effect.map((result) => result.matches.map((match) => match.path).toSorted()),
      );

    expect(yield* paths("src/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("!other/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("*.js hel+o")).toEqual(["other/app.js"]);
    expect(yield* paths("Api/uSERS")).toEqual(["src/api.ts"]);
    expect(yield* paths("src/ api/users")).toEqual(["src/api.ts"]);
    expect(yield* paths("/api/")).toEqual(["src/api.ts"]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("runs filter-shaped constraint-only regex queries case-insensitively", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "oni-search-constraint-only-regex-",
    });
    yield* fileSystem.writeFileString(
      path.join(cwd, "notes.txt"),
      [
        "!hello",
        "!HELLO",
        "TYPE:TS",
        "!foo !bar",
        "!FOO !BAR",
        "!foo/bar",
        "SRC/ DST/",
        "SRC/  DST/",
        "SRC/\tDST/",
        "SRC/DST/",
        "SRC//",
        "SRC///",
        "src/ only",
        "SRC//A",
        "SRC/ /A",
        "SRC/XTS",
        "SRC/   XTS",
        "SRC/.TS",
        "SRC/   .TS",
        "!FOO.TS",
        "!FOO   .TS",
        "!FOO/A",
        "!FOO  /A",
        "!FOO   /A",
        "SRC/ !FOO",
        "SRC !FOO",
        "SRC/!FOO",
        "SRC/!FOO/",
        "SRC/OTHER",
        "SRC/A/",
        "SRC/\\X{ 41}/",
        "(?x)SRC/(?x )DST/",
        "SRC/{",
        "SRC/0",
        "SRC/}",
        "*.TS",
        "FOO{A,B}",
        " ",
        "C",
        "S",
        "Z",
        "F",
      ].join("\n") + "\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "foo.txt"), "O\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string) =>
      searchIndex.searchContents({
        query,
        limit: 50,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      });
    const lines = (query: string) =>
      search(query).pipe(
        Effect.map((result) => result.matches.map((match) => match.lineContent.trim())),
      );

    expect(yield* lines("!hello")).toEqual(["!hello", "!HELLO"]);
    expect(yield* lines("!HELLO")).toEqual(["!hello", "!HELLO"]);
    expect(yield* lines("type:ts")).toEqual(["TYPE:TS"]);
    expect(yield* lines("!foo !bar")).toEqual(["!foo !bar", "!FOO !BAR"]);
    expect(yield* lines("src/ dst/")).toEqual(["SRC/ DST/"]);
    expect(yield* lines("src/  dst/")).toEqual(["SRC/  DST/"]);
    expect(yield* lines("src/\tdst/")).toEqual(["SRC/\tDST/"]);
    expect(yield* lines("src/ ?/a")).toEqual(["SRC//A", "SRC/ /A"]);
    const spaceStarSrc = yield* search("src/ *.ts");
    expect(spaceStarSrc.regexFallbackError).toBeUndefined();
    expect(spaceStarSrc.matches.map((match) => match.lineContent.trim())).toEqual([
      "SRC/XTS",
      "SRC/   XTS",
      "SRC/.TS",
      "SRC/   .TS",
    ]);
    const spaceStarBang = yield* search("!foo *.ts");
    expect(spaceStarBang.regexFallbackError).toBeUndefined();
    expect(spaceStarBang.matches.map((match) => match.lineContent.trim())).toEqual([
      "!FOO.TS",
      "!FOO   .TS",
    ]);
    expect(yield* lines("!foo {0,2}/a")).toEqual(["!FOO/A", "!FOO  /A"]);
    expect(yield* lines("src/*\\ !foo")).toEqual(["SRC/ !FOO", "SRC !FOO"]);
    expect(yield* lines("(?x)src/ !foo")).toEqual(["SRC/!FOO", "SRC/!FOO/"]);
    expect(yield* lines("src/ (?x)dst/")).toEqual(["SRC/ DST/"]);
    expect(yield* lines("(?:(?x)src/) !foo")).toEqual(["SRC/ !FOO"]);
    const classWithLiteralX = yield* search("[(?x)/ !foo]");
    expect(classWithLiteralX.matches.some((match) => match.lineContent === " ")).toBe(true);
    const scopedFreeSpacingStar = yield* search("(?x:src/) *.ts");
    expect(scopedFreeSpacingStar.regexFallbackError).toBeUndefined();
    expect(scopedFreeSpacingStar.matches.map((match) => match.lineContent.trim())).toEqual([
      "SRC/XTS",
      "SRC/   XTS",
      "SRC/.TS",
      "SRC/   .TS",
    ]);
    const disabledFreeSpacingClass = yield* lines("(?x)src/ (?-x)[a/b !foo]");
    expect(disabledFreeSpacingClass).not.toContain("SRC/{");
    expect(disabledFreeSpacingClass).not.toContain("SRC/0");
    expect(disabledFreeSpacingClass).not.toContain("SRC/}");
    expect(disabledFreeSpacingClass).toContain("SRC/!FOO");
    expect(yield* lines("(?x)src/ #dst/\n!foo")).toEqual(["SRC/!FOO", "SRC/!FOO/"]);
    expect(yield* lines(String.raw`(?x)src/ #dst/\n!foo/`)).toEqual(["SRC/!FOO/"]);
    const invalidFlagHeader = yield* search("(?x)src/(?x )dst/");
    expect(invalidFlagHeader.regexFallbackError).toBeDefined();
    expect(invalidFlagHeader.matches.map((match) => match.lineContent.trim())).toEqual([
      "(?x)SRC/(?x )DST/",
    ]);
    const invalidHexEscape = yield* search(String.raw`src/\x{ 41}/`);
    expect(invalidHexEscape.regexFallbackError).toBeDefined();
    expect(invalidHexEscape.matches.map((match) => match.lineContent.trim())).toEqual([
      String.raw`SRC/\X{ 41}/`,
    ]);
    const freeSpacingHexEscape = yield* search(String.raw`(?x)src/\x{ 41}/`);
    expect(freeSpacingHexEscape.regexFallbackError).toBeUndefined();
    expect(freeSpacingHexEscape.matches.map((match) => match.lineContent.trim())).toEqual([
      "SRC/A/",
    ]);
    const countedSpaced = yield* search("src/{1, 2}/");
    expect(countedSpaced.regexFallbackError).toBeUndefined();
    expect(countedSpaced.matches.map((match) => match.lineContent.trim())).toEqual([
      "SRC//",
      "SRC///",
      "SRC//A",
    ]);
    const countedSpacedBoth = yield* search("src/{1,  2}/");
    expect(countedSpacedBoth.regexFallbackError).toBeUndefined();
    expect(countedSpacedBoth.matches.map((match) => match.lineContent.trim())).toEqual([
      "SRC//",
      "SRC///",
      "SRC//A",
    ]);
    expect(yield* lines("*.ts")).toEqual(["*.TS"]);
    expect(yield* lines("foo{a,b}")).toEqual(["FOO{A,B}"]);
    expect(yield* lines("[a/b !foo]")).toContain("F");
    expect(yield* lines("[a/b !foo]")).not.toContain("Z");
    const bracketSrc = yield* search("[a/b src/ !bar]");
    expect(
      bracketSrc.matches.some(
        (match) => match.path === "notes.txt" && match.lineContent.trim() === "C",
      ),
    ).toBe(true);
    expect(
      bracketSrc.matches.some(
        (match) => match.path === "notes.txt" && match.lineContent.trim() === "S",
      ),
    ).toBe(true);
    const bracketBang = yield* search("[a/b !foo !bar]");
    expect(
      bracketBang.matches.some(
        (match) => match.path === "foo.txt" && match.lineContent.trim() === "O",
      ),
    ).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("skips .git segments but keeps .gitignore and .github searchable", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-search-git-segment-" });
    yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
    yield* fileSystem.makeDirectory(path.join(cwd, ".github"));
    yield* fileSystem.makeDirectory(path.join(cwd, "linked"));
    yield* fileSystem.writeFileString(path.join(cwd, ".github/ci.yml"), "needle\n");
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "# needle\n");
    yield* fileSystem.writeFileString(path.join(cwd, "linked/.git"), "gitdir: needle\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const result = yield* searchIndex.searchContents({
      query: "needle",
      limit: 10,
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });

    expect(result.matches.map((match) => match.path).toSorted()).toEqual([
      ".github/ci.yml",
      ".gitignore",
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("answers content searches with git grep while a slow content index builds", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const repoRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-content-warmup-" });
    yield* vcsProcess.run({
      operation: "test.gitInit",
      command: "git",
      args: ["init"],
      cwd: repoRoot,
    });
    // User git config must not change git grep's records or make it refuse --untracked.
    for (const setting of ["grep.column", "grep.fullName", "submodule.recurse"]) {
      yield* vcsProcess.run({
        operation: "test.gitConfig",
        command: "git",
        args: ["config", setting, "true"],
        cwd: repoRoot,
      });
    }
    const cwd = path.join(repoRoot, "project");
    yield* fileSystem.makeDirectory(cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\ndata/\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.writeFileString(
      path.join(cwd, "src/a.ts"),
      "const Needle = 1;\r\nneedles(a.b);\nnone\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "needle\n");
    // fff leaves out what `.ignore` excludes, so git results must leave it out too.
    yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "out/\n!data/\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "out/deep"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(cwd, "out/deep/g.txt"), "needle\n");
    // Git grep reads a file whole, so it must not be given one over fff's 10 MiB cap: untracked,
    // under a folder `.ignore` re-includes, or tracked with a small blob behind a clean filter.
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 64, " ");
    oversized.write("needle kiwi\n");
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess.run({ operation: "test.git", command: "git", args, cwd });
    yield* fileSystem.writeFile(path.join(cwd, "oversized.txt"), oversized);
    yield* fileSystem.makeDirectory(path.join(cwd, "data"));
    yield* fileSystem.writeFile(path.join(cwd, "data/large.txt"), oversized);
    yield* fileSystem.writeFileString(path.join(cwd, "data/small.txt"), "kiwi\n");
    yield* git("config", "filter.pointer.clean", "git hash-object --stdin");
    yield* fileSystem.writeFileString(
      path.join(repoRoot, ".git/info/attributes"),
      "*.bin filter=pointer\n",
    );
    yield* fileSystem.writeFile(path.join(cwd, "filtered.bin"), oversized);
    yield* git("add", "filtered.bin");

    let isWarmupComplete = false;
    const grep = vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [],
        totalMatched: 0,
        totalFilesSearched: 0,
        totalFiles: 0,
        filteredFileCount: 0,
        nextCursor: null,
      } satisfies GrepResult,
    }));
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
      getScanProgressAsync: async () => ({
        ok: true as const,
        value: { isScanning: false, isWarmupComplete },
      }),
      watchAsync: async () => ({ ok: true as const, value: () => undefined }),
      grepAsync: grep,
    } as unknown as FileFinder;
    const noPcreFinder = {
      ...finder,
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create")
      .mockReturnValueOnce({ ok: true, value: finder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder })
      .mockReturnValueOnce({ ok: true, value: noPcreFinder });

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (input: Partial<Parameters<typeof searchIndex.searchContents>[0]>) =>
      searchIndex.searchContents({
        query: "needle",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
        ...input,
      });

    expect(yield* search({})).toEqual({
      matches: [
        {
          path: "src/a.ts",
          lineNumber: 1,
          lineContent: "const Needle = 1;",
          matchRanges: [{ start: 6, end: 12 }],
        },
        {
          path: "src/a.ts",
          lineNumber: 2,
          lineContent: "needles(a.b);",
          matchRanges: [{ start: 0, end: 6 }],
        },
      ],
      truncated: false,
    });
    expect((yield* search({ caseSensitive: true, wholeWord: true })).matches).toEqual([]);
    expect((yield* search({ query: "kiwi" })).matches.map((match) => match.path)).toEqual([
      "data/small.txt",
    ]);
    expect((yield* search({ query: "a.b" })).matches.map((match) => match.matchRanges)).toEqual([
      [{ start: 8, end: 11 }],
    ]);
    expect(
      (yield* search({ query: "ne+dles?", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([[{ start: 6, end: 12 }], [{ start: 0, end: 7 }]]);
    // Git's match text can end on the `\r` of a CRLF line.
    expect(
      (yield* search({ query: "needle|1;.*", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([
      [
        { start: 6, end: 12 },
        { start: 15, end: 17 },
      ],
      [{ start: 0, end: 6 }],
    ]);
    expect(
      (yield* search({ query: "\\r", useRegex: true })).matches.map((match) => match.matchRanges),
    ).toEqual([[]]);
    expect(
      (yield* search({ query: "[a-z]e", useRegex: true })).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([
      [{ start: 4, end: 6 }],
      [
        { start: 6, end: 8 },
        { start: 10, end: 12 },
      ],
      [
        { start: 0, end: 2 },
        { start: 4, end: 6 },
      ],
      [{ start: 2, end: 4 }],
    ]);
    const invalid = yield* search({ query: "a.b(", useRegex: true });
    expect(invalid.matches).toEqual([]);
    expect(invalid.regexFallbackError).toBeDefined();
    expect(yield* search({ limit: 1 })).toMatchObject({ truncated: true });
    expect(grep).not.toHaveBeenCalled();

    // When git cannot give regex results or their ranges, fff answers once ready instead.
    const failingGitIndex = (
      failingArgument: string,
      stderr: string,
      output: { readonly exitCode: number; readonly stdout: string } = {
        exitCode: 128,
        stdout: "",
      },
    ) =>
      WorkspaceSearchIndex.make(cwd, "content").pipe(
        Effect.provideService(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              input.args.includes(failingArgument)
                ? Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(output.exitCode),
                    stdout: output.stdout,
                    stderr,
                    stdoutTruncated: output.exitCode === 0,
                    stderrTruncated: false,
                  })
                : vcsProcess.run(input),
          }),
        ),
      );
    const regexInput = {
      query: "ne+dles?",
      limit: 10,
      caseSensitive: false,
      wholeWord: true,
      useRegex: true,
    };
    const noPcreIndex = yield* failingGitIndex(
      "-P",
      "fatal: cannot use Perl-compatible regexes when not compiled with USE_LIBPCRE\n",
    );
    expect((yield* noPcreIndex.searchContents(regexInput)).regexFallbackError).toBeUndefined();
    expect(grep).toHaveBeenCalledTimes(1);
    const noRangesIndex = yield* failingGitIndex("-o", "fatal: unexpected failure\n");
    yield* noRangesIndex.searchContents(regexInput);
    expect(grep).toHaveBeenCalledTimes(2);
    // Ranges output cut off after line 1: line 2 is left out and the result says so.
    const cutRangesIndex = yield* failingGitIndex("-o", "", {
      exitCode: 0,
      stdout: "src/a.ts\u00001\u00007\u0000Needle\nsrc/a.ts\u00002",
    });
    expect(yield* cutRangesIndex.searchContents(regexInput)).toEqual({
      matches: [
        {
          path: "src/a.ts",
          lineNumber: 1,
          lineContent: "const Needle = 1;",
          matchRanges: [{ start: 6, end: 12 }],
        },
      ],
      truncated: true,
    });
    // A column that does not point at its text (a file edited between the two runs, or invalid
    // UTF-8 before the match) still lands on that text, never on other text.
    const staleRangesIndex = yield* failingGitIndex("-o", "", {
      exitCode: 0,
      stdout: "src/a.ts\u00001\u00001\u0000Needle\n",
    });
    expect(
      (yield* staleRangesIndex.searchContents(regexInput)).matches.map(
        (match) => match.matchRanges,
      ),
    ).toEqual([[{ start: 6, end: 12 }]]);
    yield* fileSystem.writeFile(
      path.join(cwd, "src/latin1.ts"),
      new Uint8Array([...Buffer.from("caf"), 0xe9, ...Buffer.from(" needle needle\n")]),
    );
    expect(
      (yield* search({ query: "needle", wholeWord: true, useRegex: true })).matches.map((match) => [
        match.path,
        match.matchRanges,
      ]),
    ).toEqual([
      ["src/a.ts", [{ start: 6, end: 12 }]],
      [
        "src/latin1.ts",
        [
          { start: 5, end: 11 },
          { start: 12, end: 18 },
        ],
      ],
    ]);
    yield* fileSystem.remove(path.join(cwd, "src/latin1.ts"));
    // Outside a UTF-8 locale, git's `.` matches one byte of `中`.
    yield* fileSystem.writeFileString(path.join(cwd, "src/cjk.ts"), "x中 y\n");
    vi.stubEnv("LC_ALL", "C");
    const partialCharacter = yield* search({ query: "x.", wholeWord: true, useRegex: true }).pipe(
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
    expect(partialCharacter.matches.map((match) => [match.path, match.matchRanges])).toEqual([
      ["src/cjk.ts", [{ start: 0, end: 2 }]],
    ]);
    yield* fileSystem.remove(path.join(cwd, "src/cjk.ts"));

    // Lines longer than the 512-character cap are matched whole, then show only ranges that fit.
    yield* fileSystem.writeFileString(
      path.join(cwd, "src/long.ts"),
      [
        `${" ".repeat(600)}token`,
        `${" ".repeat(507)}tokenized`,
        `é token ${"d".repeat(600)} token`,
        `é tokenized${" ".repeat(600)}token`,
        // The cap falls inside the emoji, so the shown line drops it whole.
        `token ${"a".repeat(505)}😀`,
      ].join("\n"),
    );
    const longLines = (input: Partial<Parameters<typeof searchIndex.searchContents>[0]>) =>
      search({ query: "token", ...input }).pipe(
        Effect.map((result) =>
          result.matches.map((match) => [
            match.lineNumber,
            match.lineContent.length,
            match.matchRanges,
          ]),
        ),
      );
    const wholeWordLines = [
      [1, 512, []],
      [3, 512, [{ start: 2, end: 7 }]],
      [4, 512, []],
      [5, 511, [{ start: 0, end: 5 }]],
    ];
    expect(yield* longLines({ wholeWord: true })).toEqual(wholeWordLines);
    expect(yield* longLines({ query: "tok+en", wholeWord: true, useRegex: true })).toEqual(
      wholeWordLines,
    );
    expect(yield* longLines({ query: "tok+en\\w*", useRegex: true })).toEqual([
      [1, 512, []],
      [2, 512, []],
      [3, 512, [{ start: 2, end: 7 }]],
      [4, 512, [{ start: 2, end: 11 }]],
      [5, 511, [{ start: 0, end: 5 }]],
    ]);

    // Windows cannot name a file with a newline.
    if (HostProcess.Platform.defaultValue() !== "win32") {
      const newlinePath = "src/one\ntwo.txt";
      yield* fileSystem.writeFileString(path.join(cwd, newlinePath), "unique_lf_needle\n");
      for (const input of [
        { query: "unique_lf_needle" },
        { query: "unique_lf_n.+", useRegex: true },
      ]) {
        expect((yield* search({ ...input, caseSensitive: true })).matches).toEqual([
          {
            path: newlinePath,
            lineNumber: 1,
            lineContent: "unique_lf_needle",
            matchRanges: [{ start: 0, end: 16 }],
          },
        ]);
      }
      yield* fileSystem.remove(path.join(cwd, newlinePath));
    }

    // More oversized files than fit on git's command line: git would read the rest whole, so the
    // search waits for the index instead.
    yield* fileSystem.makeDirectory(path.join(cwd, "many"));
    for (let index = 0; index < 100; index += 1) {
      yield* fileSystem.link(
        path.join(cwd, "oversized.txt"),
        path.join(cwd, `many/${String(index).padEnd(200, "x")}.txt`),
      );
    }
    expect((yield* Effect.flip(search({})))._tag).toBe("WorkspaceSearchIndexScanTimedOut");
    yield* fileSystem.remove(path.join(cwd, "many"), { recursive: true });

    // Git would search a file filter as text, so a filtered query waits for the index.
    for (const query of ["src/ needle", "needle *.ts"]) {
      expect((yield* Effect.flip(search({ query })))._tag).toBe("WorkspaceSearchIndexScanTimedOut");
    }

    isWarmupComplete = true;
    yield* search({});
    expect(grep).toHaveBeenCalledTimes(3);
    expect(finder.destroy).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

// Git stops at 100 lines per file, so lines that only contain the word must not use them up.

// Git grep's standard excludes skip every Git-ignored file, so a folder a `.ignore` re-includes needs its own pass.

function fakeSymlinkFinder(
  directories: ReadonlyArray<string>,
  options: {
    readonly indexed?: ReadonlyArray<{
      readonly path: string;
      readonly kind: "file" | "directory";
    }>;
    readonly watchFailures?: number;
  } = {},
) {
  const watchers: Array<(events: ReadonlyArray<WatchEvent>) => void> = [];
  let watchFailures = options.watchFailures ?? 0;
  // fff's pageIndex is an offset into the results, not a page number.
  const directorySearch = vi.fn(
    async (_query: string, searchOptions?: { pageIndex?: number; pageSize?: number }) => {
      const offset = searchOptions?.pageIndex ?? 0;
      const items = directories.slice(offset, offset + (searchOptions?.pageSize ?? 100));
      return {
        ok: true as const,
        value: {
          items: items.map((relativePath) => ({ relativePath })),
          totalMatched: directories.length,
        },
      };
    },
  );
  const indexedItems = (options.indexed ?? []).map((entry) => ({
    type: entry.kind,
    item: { relativePath: entry.path, fileName: entry.path.split("/").at(-1) },
  }));
  const finder = {
    destroy: vi.fn(),
    waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
    // fff's isScanning waits on the picker lock on the JS thread.
    isScanning: () => {
      throw new Error("isScanning must not run on the JS thread");
    },
    getScanProgressAsync: async () => ({
      ok: true as const,
      value: { isScanning: false },
    }),
    // fff's watch waits on the picker lock on the JS thread.
    watch: () => {
      throw new Error("watch must not run on the JS thread");
    },
    watchAsync: async (callback: (events: ReadonlyArray<WatchEvent>) => void) => {
      if (watchFailures > 0) {
        watchFailures -= 1;
        return { ok: false as const, error: "File system watcher is not ready" };
      }
      watchers.push(callback);
      return { ok: true as const, value: () => undefined };
    },
    directorySearchAsync: directorySearch,
    fileSearchAsync: async () => {
      const items = indexedItems.flatMap((entry) => (entry.type === "file" ? [entry.item] : []));
      return { ok: true as const, value: { items, scores: [], totalMatched: items.length } };
    },
    mixedSearchAsync: async () => ({
      ok: true as const,
      value: { items: indexedItems, totalMatched: indexedItems.length },
    }),
  } as unknown as FileFinder;
  vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });
  return {
    directorySearch,
    notifyWatchers: (events: ReadonlyArray<WatchEvent>) =>
      watchers.forEach((watcher) => watcher(events)),
  };
}

const listedPaths = (searchIndex: WorkspaceSearchIndex.WorkspaceSearchIndex["Service"]) =>
  searchIndex.list().pipe(Effect.map((result) => result.entries.map((entry) => entry.path)));

it.effect("lists the links beside one whose target hangs, and asks it again later", () =>
  Effect.scoped(
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "onicode-symlink-stalled-" });
      yield* fileSystem.makeDirectory(path.join(cwd, "share"));
      yield* fileSystem.writeFileString(path.join(cwd, "a.ts"), "");
      yield* fileSystem.symlink("share", path.join(cwd, "stalled"));
      yield* fileSystem.symlink("a.ts", path.join(cwd, "link.ts"));
      const stalledPath = path.join(cwd, "stalled");
      const healthyPath = path.join(cwd, "link.ts");
      const stalledStarted = yield* Deferred.make<void>();
      const stalledProbed = Promise.withResolvers<void>();
      const releases: Array<() => void> = [];
      const stat = vi.mocked(NodeFSP.stat);
      const realStat = stat.getMockImplementation()!;
      // The healthy link answers only once the stalled one is probed too, so a walk that probes
      // one link at a time never finishes, whichever order the folder lists them in.
      stat.mockImplementation(((target: string) => {
        if (target === healthyPath) return stalledProbed.promise.then(() => realStat(target));
        if (target !== stalledPath) return realStat(target);
        Deferred.doneUnsafe(stalledStarted, Effect.void);
        stalledProbed.resolve();
        return new Promise((resolve) => releases.push(() => resolve(realStat(target))));
      }) as typeof NodeFSP.stat);
      // The healthy link resolves with real I/O; the clock moves only after it answered.
      const linkResolved = yield* Deferred.make<void>();
      const realpath = vi.mocked(NodeFSP.realpath);
      const realRealpath = realpath.getMockImplementation()!;
      realpath.mockImplementation((async (target: string) => {
        const resolved = await realRealpath(target);
        if (target.endsWith(`${path.sep}link.ts`)) Deferred.doneUnsafe(linkResolved, Effect.void);
        return resolved;
      }) as typeof NodeFSP.realpath);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const release of releases) release();
          stat.mockImplementation(realStat);
          realpath.mockImplementation(realRealpath);
        }),
      );
      const { directorySearch } = fakeSymlinkFinder([]);

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd);
      const listing = yield* Effect.forkChild(listedPaths(searchIndex));
      yield* Deferred.await(stalledStarted);
      yield* Deferred.await(linkResolved);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(listing)).toEqual(["link.ts"]);

      // A scan that left a link unanswered is kept for a while, then asked again, though a
      // watcher is up.
      yield* TestClock.adjust("2 seconds");
      expect(yield* listedPaths(searchIndex)).toEqual(["link.ts"]);
      expect(directorySearch).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust("30 seconds");
      expect(yield* listedPaths(searchIndex)).toEqual(["link.ts"]);
      expect(directorySearch).toHaveBeenCalledTimes(2);
    }),
  ).pipe(Effect.provide(testLayer)),
);

it.effect("asks a link again soon when it only waited behind busy probes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "onicode-symlink-crowded-" });
      const busy = yield* fileSystem.makeTempDirectoryScoped({ prefix: "onicode-symlink-busy-" });
      yield* fileSystem.writeFileString(path.join(cwd, "a.ts"), "");
      yield* fileSystem.symlink("a.ts", path.join(cwd, "link.ts"));
      const busyLinks = ["a", "b", "c"].map((name) => path.join(busy, name));
      for (const link of busyLinks) {
        yield* fileSystem.makeDirectory(`${link}-target`);
        yield* fileSystem.symlink(`${link}-target`, link);
      }
      // Leads into a probe left stuck, so it answers nothing at once beside the crowded one.
      yield* fileSystem.symlink(busyLinks[0]!, path.join(cwd, "stalled"));
      const busyStarted = yield* Deferred.make<void>();
      const busyCalls: string[] = [];
      const releases: Array<() => void> = [];
      const stat = vi.mocked(NodeFSP.stat);
      const realStat = stat.getMockImplementation()!;
      stat.mockImplementation(((target: string) => {
        if (!busyLinks.includes(target)) return realStat(target);
        busyCalls.push(target);
        if (busyCalls.length === busyLinks.length) Deferred.doneUnsafe(busyStarted, Effect.void);
        return new Promise((resolve) => releases.push(() => resolve(realStat(target))));
      }) as typeof NodeFSP.stat);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const release of releases) release();
          stat.mockImplementation(realStat);
        }),
      );
      // Probes hold every slot: one outlived its caller's timeout, the others' callers moved on,
      // as typing does.
      const holders = yield* Effect.forEach(busyLinks, (link) =>
        Effect.forkChild(resolveLinkTarget(link)),
      );
      yield* Deferred.await(busyStarted);
      const [timedOut, ...movedOn] = holders;
      yield* Fiber.interruptAll(movedOn);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(timedOut!)).toBeUndefined();
      // The pool queues a caller with a fresh `Promise.withResolvers`; nothing else here makes one.
      const linkQueued = yield* Deferred.make<void>();
      const withResolvers = Promise.withResolvers;
      const queueSpy = vi.spyOn(Promise, "withResolvers").mockImplementation((() => {
        Deferred.doneUnsafe(linkQueued, Effect.void);
        return withResolvers.call(Promise);
      }) as typeof Promise.withResolvers);
      yield* Effect.addFinalizer(() => Effect.sync(() => queueSpy.mockRestore()));
      const { directorySearch } = fakeSymlinkFinder([]);

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd);
      const listing = yield* Effect.forkChild(listedPaths(searchIndex));
      yield* Deferred.await(linkQueued);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(listing)).toEqual([]);

      for (const release of releases) release();
      yield* TestClock.adjust("2 seconds");
      expect(yield* listedPaths(searchIndex)).toEqual(["link.ts"]);
      expect(directorySearch).toHaveBeenCalledTimes(2);
    }),
  ).pipe(Effect.provide(testLayer)),
);

// fff reads HOME on Linux and macOS but the user profile on Windows, so a temp HOME cannot stand in there.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses to index a workspace rooted at the home directory",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "oni-search-home-" }),
        );
        yield* fs.makeDirectory(path.join(home, "OneDrive", "Remix"), { recursive: true });
        yield* fs.writeFileString(path.join(home, "OneDrive", "Remix", "part.stl"), "solid part\n");
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv("HOME", home)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        const result = yield* WorkspaceSearchIndex.make(home).pipe(
          Effect.flatMap((searchIndex) => searchIndex.search("stl", 50, undefined, false)),
          Effect.map(({ entries }) => entries),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: (error) => Effect.succeed(error._tag),
          }),
        );

        expect(result).toBe("WorkspaceSearchIndexCreateFailed");
      }),
    ).pipe(Effect.provide(testLayer)),
);

// ripgrep and fff let a matching `.ignore` decide ahead of `.gitignore`, so Git's list must not hide it.

const PAIR_LINES = Array.from({ length: 60 }, (_, n) => `pairs.txt:${2 * n + 2}:0-6`);

// Real fff: the native whole-word pattern must return what the plain search and the JS word check did.
it.live.each([
  // capped.txt: 100 `éneedle` lines fill fff's per-file cap unless fff's word boundary is the JS
  // check's: `²needle` is not a whole word to it, while `needle＿x` and `‿needle` are, though `\b`
  // counts `＿` and `‿` as word characters and `²` as none.
  {
    query: "needle",
    caseSensitive: true,
    expected: [
      "capped.txt:101:0-6",
      "digits.txt:101:0-6",
      "notes.md:1:0-6",
      "notes.md:2:0-6",
      "notes.md:3:1-7",
      ...PAIR_LINES,
      "words.ts:2:0-6,8-14",
    ],
  },
  {
    query: "NEEDLE",
    caseSensitive: false,
    expected: [
      "capped.txt:101:0-6",
      "digits.txt:101:0-6",
      "notes.md:1:0-6",
      "notes.md:2:0-6",
      "notes.md:3:1-7",
      ...PAIR_LINES,
      "words.ts:2:0-6,8-14",
    ],
  },
  // fff reads `*.ts` as a file constraint, which a regex built around the whole query would lose.
  { query: "*.ts needle", caseSensitive: true, expected: ["words.ts:2:0-6,8-14"] },
  // Plain search folds ASCII case only: `ſ` is not an `s`, and the Kelvin sign is not a `k`.
  { query: "s", caseSensitive: false, expected: ["fold.txt:2:0-1"] },
  { query: "k", caseSensitive: false, expected: ["fold.txt:4:0-1"] },
  // fff stops at 100 lines per file, so the 150 lines of a longer word must not use them up.
  {
    query: "wörld",
    caseSensitive: true,
    expected: ["unicode.txt:151:0-5", "unicode.txt:152:7-12", "unicode.txt:156:1-6"],
  },
  // ASCII letters fold and non-ASCII capitals match both their typed case and lowercase form.
  {
    query: "WÖRLD",
    caseSensitive: false,
    expected: [
      "unicode.txt:151:0-5",
      "unicode.txt:152:0-5,7-12",
      "unicode.txt:153:0-5",
      "unicode.txt:156:1-6",
    ],
  },
  // `²` is a word character here but not for a Rust `\b`, and a byte that is not UTF-8 ends a word.
  { query: "²", caseSensitive: true, expected: ["unicode.txt:155:0-1"] },
])("matches whole words in a real workspace for $query", ({ query, caseSensitive, expected }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-search-whole-word-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.ts"),
      "needleSuffix\nneedle, needle.\n\u00e9needle\n",
    );
    yield* fileSystem.writeFileString(
      path.join(cwd, "notes.md"),
      "needle *.ts\nneedle\uff3fx\n\u203fneedle\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "fold.txt"), "\u017f\ns\n\u212a\nk\n");
    yield* fileSystem.writeFileString(
      path.join(cwd, "capped.txt"),
      `${"\u00e9needle\n".repeat(100)}needle\n`,
    );
    yield* fileSystem.writeFileString(
      path.join(cwd, "digits.txt"),
      `${"\u00b2needle\n".repeat(100)}needle\n`,
    );
    // A boundary that took the newline would count each `needle` on the `skip` line above it.
    yield* fileSystem.writeFileString(path.join(cwd, "pairs.txt"), "skip\nneedle\n".repeat(60));
    yield* fileSystem.writeFile(
      path.join(cwd, "unicode.txt"),
      Buffer.concat([
        Buffer.from(`${"wörldé\n".repeat(150)}wörld\nWöRLD “wörld”\nWÖRLD\nwörld²\n²`),
        Buffer.of(0xff, 0x0a, 0xff),
        Buffer.from("wörld"),
        Buffer.of(0xe2, 0x82, 0x0a),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const result = yield* searchIndex.searchContents({
      query,
      limit: 500,
      caseSensitive,
      wholeWord: true,
      useRegex: false,
    });

    expect(
      result.matches
        .map(
          (match) =>
            `${match.path}:${match.lineNumber}:${match.matchRanges.map((range) => `${range.start}-${range.end}`).join(",")}`,
        )
        .toSorted(),
    ).toEqual(expected.toSorted());
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds indexed whole-word hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-search-long-line-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      [
        `${" ".repeat(600)}needle`,
        `${" ".repeat(600)}needleSuffix`,
        // The preview is cut right after these hits, and inside the é.
        `${" ".repeat(505)}needle\u00e9`,
        `${" ".repeat(506)}needle ${"x".repeat(100)}`,
        // Rust's `\b` takes `²` for a boundary; the JS word check does not.
        `${" ".repeat(600)}needle²`,
        "needleé x",
      ].join("\n"),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { query?: string; wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual([1, 2, 3, 4, 5, 6]);
    expect(yield* search({ wholeWord: true, useRegex: false })).toEqual([1, 4]);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // An empty alternative matches beside any space, which must not confirm a long line.
    expect(yield* search({ query: "needle|^", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    expect(yield* search({ query: "ne+dle", wholeWord: true, useRegex: true })).toEqual([1, 4]);
    // The shorter alternative must not hide the whole word that starts with it.
    const alternatives = yield* searchIndex.searchContents({
      query: "needle|needleé",
      limit: 10,
      caseSensitive: true,
      wholeWord: true,
      useRegex: true,
    });
    expect(alternatives.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
      [1, []],
      [3, []],
      [4, [{ start: 506, end: 512 }]],
      [6, [{ start: 0, end: 7 }]],
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds plain whole-word phrase hits past the line preview", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-search-long-phrase-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "long.ts"),
      `${" ".repeat(600)}user.id\n${" ".repeat(600)}user.idle\n${" ".repeat(600)}User.Id here\n`,
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; caseSensitive: boolean }) =>
      searchIndex
        .searchContents({ query: "user.id", limit: 10, useRegex: false, ...options })
        .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

    expect(yield* search({ wholeWord: false, caseSensitive: true })).toEqual([1, 2]);
    expect(yield* search({ wholeWord: true, caseSensitive: true })).toEqual([1]);
    expect(yield* search({ wholeWord: true, caseSensitive: false })).toEqual([1, 3]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("finds non-ASCII capitals as typed with match case off", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-search-capitals-" });
    yield* fileSystem.writeFileString(
      path.join(cwd, "notes.md"),
      "Über alles\nÜBER\nCafé au lait\nη οδος εδω\nÉCOLE/X\nécole/x\nStraße\nSTRAẞE\n",
    );
    yield* fileSystem.writeFileString(
      path.join(cwd, "words.md"),
      `${"Überall\n".repeat(150)}Über\n`,
    );

    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.writeFileString(path.join(cwd, "src", "notes.rs"), "café");
    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string, wholeWord = false, caseSensitive = false) =>
      searchIndex
        .searchContents({ query, limit: 10, caseSensitive, wholeWord, useRegex: false })
        .pipe(
          Effect.map((result) =>
            result.matches
              .filter((match) => wholeWord || match.path === "notes.md")
              .map(({ path, lineNumber, matchRanges }) => [path, lineNumber, matchRanges]),
          ),
        );

    const ueber = [
      ["notes.md", 1, [{ start: 0, end: 4 }]],
      ["notes.md", 2, [{ start: 0, end: 4 }]],
    ];
    expect(yield* search("Über")).toEqual(ueber);
    expect(yield* search("ÜBER")).toEqual(ueber);
    expect(yield* search("über")).toEqual(ueber);
    expect(yield* search("café")).toEqual([["notes.md", 3, [{ start: 0, end: 4 }]]]);
    expect(yield* search("uber")).toEqual([]);
    expect(yield* search("über", false, true)).toEqual([]);
    // A lowered capital still finds the lowercase letter, final sigma included, as before.
    expect(yield* search("CAFÉ")).toEqual([["notes.md", 3, [{ start: 0, end: 4 }]]]);
    expect(yield* search("ΟΔΟΣ")).toEqual([["notes.md", 4, [{ start: 2, end: 6 }]]]);
    // ß uppercases to SS in JavaScript, so ß and ẞ are paired by hand.
    const strasse = [
      ["notes.md", 7, [{ start: 0, end: 6 }]],
      ["notes.md", 8, [{ start: 0, end: 6 }]],
    ];
    expect(yield* search("straße")).toEqual(strasse);
    expect(yield* search("STRAẞE")).toEqual(strasse);
    // A whole word is still found past 100 lines that hold it inside longer words.
    expect(yield* search("Über", true)).toEqual([
      ...ueber,
      ["words.md", 151, [{ start: 0, end: 4 }]],
    ]);
    expect(yield* search("über", true)).toEqual([
      ...ueber,
      ["words.md", 151, [{ start: 0, end: 4 }]],
    ]);
    // A slash inside one word is text, not a path filter.
    const school = [
      ["notes.md", 5, [{ start: 0, end: 7 }]],
      ["notes.md", 6, [{ start: 0, end: 7 }]],
    ];
    expect(yield* search("ÉCOLE/X")).toEqual(school);
    expect(yield* search("école/x")).toEqual(school);
    for (const query of ["src/ café", "café src/", "*.rs café"]) {
      const result = yield* searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect(result.matches.map(({ path, lineNumber }) => [path, lineNumber])).toEqual([
        ["src/notes.rs", 1],
      ]);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "whole-word regex search finds a word past 100 lines that hold it inside longer words",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-search-regex-cap-" });
      yield* fileSystem.writeFileString(
        path.join(cwd, "words.ts"),
        `${"getUserName\n".repeat(110)}getUser\n`,
      );

      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const result = yield* searchIndex.searchContents({
        query: "get[U]ser",
        limit: 10,
        caseSensitive: true,
        wholeWord: true,
        useRegex: true,
      });
      expect(result.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
        [111, [{ start: 0, end: 7 }]],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("maps fff content match ranges on non-UTF-8 lines", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-search-non-utf8-" });
    yield* fileSystem.writeFile(
      path.join(cwd, "latin1.ts"),
      Buffer.concat([
        Buffer.from("caf"),
        Buffer.of(0xe9),
        Buffer.from(" needle\r\ncaf"),
        Buffer.of(0xe9, 0xe9),
        Buffer.from(" needle needle\r\n"),
      ]),
    );

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (options: { wholeWord: boolean; useRegex: boolean }) =>
      searchIndex
        .searchContents({ query: "needle", limit: 10, caseSensitive: true, ...options })
        .pipe(
          Effect.map((result) =>
            result.matches.map((match) => [match.lineNumber, match.matchRanges]),
          ),
        );
    const expected = [
      [1, [{ start: 5, end: 11 }]],
      [
        2,
        [
          { start: 6, end: 12 },
          { start: 13, end: 19 },
        ],
      ],
    ];
    expect(yield* search({ wholeWord: false, useRegex: false })).toEqual(expected);
    expect(yield* search({ wholeWord: true, useRegex: true })).toEqual(expected);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "content search reports a file past the per-file match cap as truncated in both backends",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-content-file-cap-" });
      yield* vcsProcess.run({ operation: "test.gitInit", command: "git", args: ["init"], cwd });
      yield* fileSystem.writeFileString(path.join(cwd, ".ignore"), "out/\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "out"));
      yield* fileSystem.writeFileString(path.join(cwd, "dense.ts"), "overcap\n".repeat(150));
      yield* fileSystem.writeFileString(path.join(cwd, "exact.ts"), "exactcap\n".repeat(100));
      yield* fileSystem.writeFileString(
        path.join(cwd, "whole.ts"),
        `${"wordcap\n".repeat(100)}${"wordcapExtra\n".repeat(20)}`,
      );
      yield* fileSystem.writeFileString(path.join(cwd, "out/dense.ts"), "igncap\n".repeat(150));
      yield* fileSystem.writeFileString(path.join(cwd, "other.ts"), "overcap\nexactcap\nigncap\n");

      const create = vi.spyOn(FileFinder, "create");
      const scanProgress = vi
        .spyOn(FileFinder.prototype, "getScanProgressAsync")
        .mockResolvedValue({
          ok: true,
          value: {
            scannedFilesCount: 0,
            isScanning: true,
            isWatcherReady: false,
            isWarmupComplete: false,
          },
        });
      const grep = vi.spyOn(FileFinder.prototype, "grepAsync");
      const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
      const search = (query: string, wholeWordRegex = false) =>
        searchIndex.searchContents({
          query,
          limit: 500,
          caseSensitive: true,
          wholeWord: wholeWordRegex,
          useRegex: wholeWordRegex,
        });
      const runChecks = Effect.fn(function* () {
        const over = yield* search("overcap");
        expect(over.matches.filter((match) => match.path === "dense.ts")).toHaveLength(100);
        expect(over.matches).toHaveLength(101);
        expect(over.truncated).toBe(true);

        const exact = yield* search("exactcap");
        expect(exact.matches).toHaveLength(101);
        expect(exact.truncated).toBe(false);

        const whole = yield* search("wordcap", true);
        expect(whole.matches).toHaveLength(100);
        expect(whole.truncated).toBe(false);

        const ignored = yield* search("igncap");
        expect(ignored.matches.map((match) => match.path)).toEqual(["other.ts"]);
        expect(ignored.truncated).toBe(false);
      });

      yield* runChecks();
      expect(grep).not.toHaveBeenCalled();
      scanProgress.mockRestore();
      const finder = create.mock.results[0]?.value;
      if (!finder?.ok) return yield* Effect.die("Could not get the native content index");
      expect(yield* Effect.promise(() => finder.value.waitForIndexReady(15_000))).toEqual({
        ok: true,
        value: true,
      });
      yield* runChecks();
      expect(grep).toHaveBeenCalled();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("fills missing shared ancestors even when a listed parent follows its children", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "oni-shared-ancestors-" });
    const items = ["a/b/c/two", "a/b/c/one", "a/b/c/", "a/b/c/two", "a/b/d/one"].map(
      (relativePath) => ({
        type: relativePath.endsWith("/") ? "directory" : "file",
        item: { relativePath },
      }),
    );
    const finder = {
      destroy: () => undefined,
      waitForIndexReady: async () => ({ ok: true, value: true }),
      getScanProgressAsync: async () => ({ ok: true, value: { isScanning: false } }),
      watchAsync: async () => ({ ok: true, value: () => undefined }),
      directorySearchAsync: async () => ({ ok: true, value: { items: [] } }),
      mixedSearchAsync: async () => ({ ok: true, value: { items, totalMatched: items.length } }),
    } as unknown as FileFinder;
    const index = yield* WorkspaceSearchIndex.make(cwd).pipe(
      Effect.provideService(WorkspaceSearchIndex.FileFinderCreate, () => ({
        ok: true,
        value: finder,
      })),
    );
    expect(yield* index.list()).toEqual({
      entries: [
        { path: "a", kind: "directory" },
        { path: "a/b", kind: "directory" },
        { path: "a/b/c", kind: "directory" },
        { path: "a/b/c/one", kind: "file" },
        { path: "a/b/c/two", kind: "file" },
        { path: "a/b/d", kind: "directory" },
        { path: "a/b/d/one", kind: "file" },
      ],
      truncated: false,
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
