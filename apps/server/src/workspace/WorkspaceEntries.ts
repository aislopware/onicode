// oxlint-disable effecttsgo/node-builtin-import -- listing needs Dirents from readdir and Promise-based stat/realpath inside async scans
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";

import type {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  ProjectEntry,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectListIgnoredFilesInput,
  ProjectListIgnoredFilesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import { isExplicitRelativePath, isNetworkPath, isWindowsAbsolutePath } from "@onicode/shared/path";
import { PATH_QUERY_PREFIX_PATTERN } from "@onicode/shared/searchRanking";

import { expandHomePath } from "@onicode/provider-core/server/pathExpansion";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { MAX_PENDING_LINK_TARGET_PROBES, resolveLinkTarget } from "./linkTargets.ts";
import { networkPathReachedBy } from "./networkLinks.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

export class WorkspaceEntriesWindowsPathUnsupportedError extends Schema.TaggedError<WorkspaceEntriesWindowsPathUnsupportedError>()(
  "WorkspaceEntriesWindowsPathUnsupportedError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    platform: Schema.String,
  },
) {
  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Windows-style workspace path '${this.partialPath}' is not supported on '${this.platform}'${cwd}.`;
  }
}

export class WorkspaceEntriesCurrentProjectRequiredError extends Schema.TaggedError<WorkspaceEntriesCurrentProjectRequiredError>()(
  "WorkspaceEntriesCurrentProjectRequiredError",
  {
    partialPath: Schema.String,
  },
) {
  override get message(): string {
    return `A current project is required to browse relative workspace path '${this.partialPath}'.`;
  }
}

export class WorkspaceEntriesReadDirectoryError extends Schema.TaggedError<WorkspaceEntriesReadDirectoryError>()(
  "WorkspaceEntriesReadDirectoryError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    parentPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get pathMissing(): boolean {
    return (this.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }

  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Failed to read workspace directory '${this.parentPath}' while browsing '${this.partialPath}'${cwd}.`;
  }
}

export const WorkspaceEntriesBrowseError = Schema.Union([
  WorkspaceEntriesWindowsPathUnsupportedError,
  WorkspaceEntriesCurrentProjectRequiredError,
  WorkspaceEntriesReadDirectoryError,
]);
export type WorkspaceEntriesBrowseError = typeof WorkspaceEntriesBrowseError.Type;

export const WorkspaceEntriesError = Schema.Union([
  WorkspaceEntriesReadDirectoryError,
  WorkspacePaths.WorkspaceRootNotExistsError,
  WorkspacePaths.WorkspaceRootCreateFailedError,
  WorkspacePaths.WorkspaceRootStatFailedError,
  WorkspacePaths.WorkspaceRootNotDirectoryError,
  WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed,
  WorkspaceSearchIndex.WorkspaceSearchIndexScanTimedOut,
  WorkspaceSearchIndex.WorkspaceSearchIndexSearchFailed,
]);
export type WorkspaceEntriesError = typeof WorkspaceEntriesError.Type;

export class WorkspaceEntries extends Context.Service<
  WorkspaceEntries,
  {
    readonly browse: (
      input: FilesystemBrowseInput,
    ) => Effect.Effect<FilesystemBrowseResult, WorkspaceEntriesBrowseError>;
    readonly list: (
      input: ProjectListEntriesInput,
    ) => Effect.Effect<ProjectListEntriesResult, WorkspaceEntriesError>;
    readonly search: (
      input: ProjectSearchEntriesInput,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceEntriesError>;
    readonly listIgnoredFiles: (
      input: ProjectListIgnoredFilesInput,
    ) => Effect.Effect<ProjectListIgnoredFilesResult, WorkspaceEntriesError>;
    readonly searchContents: (
      input: ProjectSearchContentsInput,
    ) => Effect.Effect<ProjectSearchContentsResult, WorkspaceEntriesError>;
    readonly refresh: (cwd: string, mode?: "passive") => Effect.Effect<void>;
  }
>()("onicode/workspace/WorkspaceEntries") {}

/** Ignored files offered for copying; more than this is a build folder, not config. */
const IGNORED_FILES_LIMIT = 200;

/** Paths sent to one `git check-ignore` call when labelling a folder's children. */
const IGNORE_CHECK_CHUNK_SIZE = 1000;

/** Below this many files, another Git process can cost more than the index lookups it saves. */
const MIN_FILES_FOR_TRACKED_LOOKUP = 100;
const resolveBrowseTarget = Effect.fn("WorkspaceEntries.resolveBrowseTarget")(function* (
  input: FilesystemBrowseInput,
  path: Path.Path,
): Effect.fn.Return<string, WorkspaceEntriesBrowseError> {
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32" && isWindowsAbsolutePath(input.partialPath)) {
    return yield* new WorkspaceEntriesWindowsPathUnsupportedError({
      cwd: input.cwd,
      partialPath: input.partialPath,
      platform,
    });
  }

  if (!isExplicitRelativePath(input.partialPath)) {
    return path.resolve(expandHomePath(input.partialPath, yield* HostProcess.HomeDirectory));
  }

  if (!input.cwd) {
    return yield* new WorkspaceEntriesCurrentProjectRequiredError({
      partialPath: input.partialPath,
    });
  }
  return path.resolve(
    expandHomePath(input.cwd, yield* HostProcess.HomeDirectory),
    input.partialPath,
  );
});

// Passive post-turn refreshes rescan live indexes; retire variants not searched recently
// instead of rebuilding them after every turn for the full idle TTL.
const PASSIVE_REFRESH_ACTIVE_WINDOW = Duration.minutes(2);
/** @public */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceSearchIndexes = yield* WorkspaceSearchIndex.WorkspaceSearchIndexMap;
  const vcsProcess = yield* VcsProcess.VcsProcess;

  const normalizeWorkspaceRoot = Effect.fn("WorkspaceEntries.normalizeWorkspaceRoot")(function* (
    cwd: string,
  ): Effect.fn.Return<string, WorkspaceEntriesError> {
    return yield* workspacePaths.normalizeWorkspaceRoot(cwd);
  });

  // Refreshing goes through `get`, which restarts the map's idle timer, so idleness is measured
  // from the last search, not the last refresh.
  const lastSearchedAt = new Map<string, number>();
  const indexIdleMillis = Duration.toMillis(WorkspaceSearchIndex.WORKSPACE_INDEX_IDLE_TTL);
  const passiveRefreshActiveMillis = Duration.toMillis(PASSIVE_REFRESH_ACTIVE_WINDOW);
  const markSearched = (indexKey: string, now: number) => {
    // A record older than the timeout counts the same as none, so it can go.
    for (const [key, searchedAt] of lastSearchedAt) {
      if (now - searchedAt >= indexIdleMillis) lastSearchedAt.delete(key);
    }
    lastSearchedAt.set(indexKey, now);
  };

  const refresh: WorkspaceEntries["Service"]["refresh"] = Effect.fn("WorkspaceEntries.refresh")(
    function* (cwd, mode) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(cwd).pipe(
        Effect.orElseSucceed(() => cwd),
      );
      for (const variant of WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_VARIANTS) {
        const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, variant);
        if (!(yield* RcMap.has(workspaceSearchIndexes.rcMap, indexKey))) {
          continue;
        }
        const searchedAt = lastSearchedAt.get(indexKey);
        const idleLimitMillis = mode === "passive" ? passiveRefreshActiveMillis : indexIdleMillis;
        if (
          searchedAt === undefined ||
          (yield* Clock.currentTimeMillis) - searchedAt >= idleLimitMillis
        ) {
          lastSearchedAt.delete(indexKey);
          yield* workspaceSearchIndexes.invalidate(indexKey);
          continue;
        }
        const recoverRefreshFailure = Effect.fn("WorkspaceEntries.recoverRefreshFailure")(
          function* (
            cause:
              | WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed
              | WorkspaceSearchIndex.WorkspaceSearchIndexRefreshFailed,
          ) {
            yield* Effect.logWarning("Failed to refresh workspace search index", {
              cwd,
              variant,
              cause,
            });
            yield* workspaceSearchIndexes.invalidate(indexKey);
          },
        );
        yield* Effect.gen(function* () {
          const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
          yield* searchIndex.refresh(mode);
        }).pipe(
          Effect.provide(workspaceSearchIndexes.get(indexKey)),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: recoverRefreshFailure,
            WorkspaceSearchIndexRefreshFailed: recoverRefreshFailure,
          }),
        );
      }
    },
  );

  const browse: WorkspaceEntries["Service"]["browse"] = Effect.fn("WorkspaceEntries.browse")(
    function* (input) {
      const resolvedInputPath = yield* resolveBrowseTarget(input, path);
      const endsWithSeparator = /[\\/]$/.test(input.partialPath) || input.partialPath === "~";
      const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath);
      const prefix = endsWithSeparator ? "" : path.basename(resolvedInputPath);

      const dirents = yield* Effect.tryPromise({
        try: () => NodeFSP.readdir(parentPath, { withFileTypes: true }),
        catch: (cause) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: input.cwd,
            partialPath: input.partialPath,
            parentPath,
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) => {
            const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
            return code === "EACCES" || code === "EPERM";
          },
          () => Effect.succeed([]),
        ),
      );

      const showHidden = endsWithSeparator || prefix.startsWith(".");
      const lowerPrefix = prefix.toLowerCase();
      const entries: Array<{ readonly name: string; readonly fullPath: string }> = [];
      const symlinkCandidates: Array<{ readonly name: string; readonly fullPath: string }> = [];
      for (const dirent of dirents) {
        // A whitespace-only name cannot cross the wire: listed names are non-blank.
        if (
          !dirent.name.toLowerCase().startsWith(lowerPrefix) ||
          (!showHidden && dirent.name.startsWith(".")) ||
          dirent.name.trim() === ""
        ) {
          continue;
        }
        const fullPath = path.join(parentPath, dirent.name);
        if (dirent.isDirectory()) {
          entries.push({ name: dirent.name, fullPath });
        } else if (dirent.isSymbolicLink()) {
          symlinkCandidates.push({ name: dirent.name, fullPath });
        }
      }
      if (symlinkCandidates.length > 0) {
        // Browsing a share the user typed allows links to elsewhere on that share.
        const root = isNetworkPath(parentPath) ? path.parse(parentPath).root : parentPath;
        const resolvedSymlinks = yield* Effect.forEach(
          symlinkCandidates,
          (candidate) =>
            resolveLinkTarget(candidate.fullPath, { link: true, within: { path, root } }).pipe(
              Effect.map((target) => (target?.kind === "directory" ? candidate : null)),
            ),
          { concurrency: MAX_PENDING_LINK_TARGET_PROBES },
        );
        for (const candidate of resolvedSymlinks) {
          if (candidate !== null) entries.push(candidate);
        }
      }

      const compare = new Intl.Collator(undefined, { numeric: true }).compare;
      return {
        parentPath,
        entries: entries.toSorted((left, right) => compare(left.name, right.name)),
      };
    },
  );

  const search: WorkspaceEntries["Service"]["search"] = Effect.fn("WorkspaceEntries.search")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      const normalizedQuery = input.query.trim().replace(PATH_QUERY_PREFIX_PATTERN, "");
      const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
      markSearched(indexKey, yield* Clock.currentTimeMillis);
      const result = yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.search(normalizedQuery, input.limit, input.kind, input.imageOnly);
      }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
      if (input.kind === "directory" || input.imageOnly) return result;
      const worktreeFiles = yield* findNestedWorktreeFiles(
        normalizedCwd,
        input.query,
        result.entries,
      );
      if (worktreeFiles.length === 0) return result;
      const entries = [...worktreeFiles, ...result.entries];
      return {
        entries: entries.slice(0, input.limit),
        truncated: result.truncated || entries.length > input.limit,
      };
    },
  );

  // The index skips gitignored folders, where agents often put worktrees (`.worktrees/x`).
  // A path relative to such a worktree is found only when it names an existing file exactly.
  const findNestedWorktreeFiles = Effect.fn("WorkspaceEntries.findNestedWorktreeFiles")(function* (
    cwd: string,
    query: string,
    indexed: ReadonlyArray<ProjectEntry>,
  ) {
    // Like the index query, `./src/a.ts` names `src/a.ts`.
    const relativePath = query
      .trim()
      .replaceAll("\\", "/")
      .replace(/^(?:\.\/)+/, "");
    if (
      !relativePath.includes("/") ||
      relativePath.endsWith("/") ||
      path.isAbsolute(relativePath) ||
      isWindowsAbsolutePath(relativePath) ||
      relativePath.split("/").some((segment) => segment === "..") ||
      indexed.some(
        (entry) =>
          entry.kind === "file" &&
          (entry.path === relativePath || entry.path.endsWith(`/${relativePath}`)),
      )
    ) {
      return [];
    }
    const listWorktrees = (args: ReadonlyArray<string>) =>
      vcsProcess
        .run({
          operation: "WorkspaceEntries.listWorktrees",
          command: "git",
          args: ["worktree", "list", "--porcelain", ...args],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
    // Only NUL framing keeps a newline in a worktree path. Pre-2.36 Git rejects `-z` as a usage
    // error (129); outside a repository both forms exit 128, so only a usage error retries.
    const framed = yield* listWorktrees(["-z"]);
    const plain = framed?.exitCode === 129 ? yield* listWorktrees([]) : undefined;
    const listed =
      framed?.exitCode === 0
        ? framed.stdout
        : plain?.exitCode === 0
          ? plain.stdout.replaceAll("\n", "\0")
          : undefined;
    if (listed === undefined) return [];
    const realCwd = yield* Effect.promise(() => NodeFSP.realpath(cwd).catch(() => cwd));
    const worktreeRoots = listed.split("\0\0").flatMap((record) => {
      const fields = record.split("\0");
      const worktree = fields.find((field) => field.startsWith("worktree "));
      // A `prunable` record's directory is gone; another checkout may now sit there.
      if (worktree === undefined || fields.some((field) => field.startsWith("prunable"))) return [];
      const root = worktree.slice("worktree ".length);
      const relativeRoot = path.relative(realCwd, root);
      return relativeRoot === "" ||
        relativeRoot === ".." ||
        relativeRoot.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeRoot)
        ? []
        : [relativeRoot.split(path.sep).join("/")];
    });
    const isFile = (candidate: string) =>
      resolveLinkTarget(path.join(realCwd, candidate), {
        within: { path, root: realCwd },
      }).pipe(Effect.map((target) => (target?.kind === "file" ? candidate : null)));
    // A pasted workspace-relative path may already name the worktree. A checkout can also
    // hold a directory of its own name, so a miss still searches inside each worktree.
    if (
      !relativePath.split("/").includes(".git") &&
      worktreeRoots.some((root) => {
        const relativeCandidate = path.relative(
          path.join(realCwd, root),
          path.join(realCwd, relativePath),
        );
        return (
          relativeCandidate !== "" &&
          relativeCandidate !== ".." &&
          !relativeCandidate.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relativeCandidate)
        );
      }) &&
      (yield* isFile(relativePath)) !== null
    ) {
      return [{ path: relativePath, kind: "file" } satisfies ProjectEntry];
    }
    const matches = yield* Effect.forEach(
      worktreeRoots,
      (root) => isFile(`${root}/${relativePath}`),
      {
        concurrency: MAX_PENDING_LINK_TARGET_PROBES,
      },
    );
    return matches
      .filter((candidate) => candidate !== null)
      .map((candidate): ProjectEntry => ({ path: candidate, kind: "file" }));
  });

  const searchContents: WorkspaceEntries["Service"]["searchContents"] = Effect.fn(
    "WorkspaceEntries.searchContents",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "content");
    markSearched(indexKey, yield* Clock.currentTimeMillis);
    return yield* Effect.gen(function* () {
      const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
      return yield* searchIndex.searchContents(input);
    }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
  });

  const list: WorkspaceEntries["Service"]["list"] = Effect.fn("WorkspaceEntries.list")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      if (input.directoryPath !== undefined) {
        const directoryPath = input.directoryPath;
        const toError = (cause: unknown) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: normalizedCwd,
            partialPath: directoryPath,
            parentPath: path.resolve(normalizedCwd, directoryPath),
            cause,
          });
        const target =
          directoryPath === ""
            ? { absolutePath: normalizedCwd, relativePath: "" }
            : yield* workspacePaths
                .resolveRelativePathWithinRoot({
                  workspaceRoot: normalizedCwd,
                  relativePath: directoryPath,
                })
                .pipe(Effect.mapError(toError));
        const isSameOrInside = (parent: string, child: string) => {
          const relativeChild = path.relative(parent, child);
          return (
            relativeChild !== ".." &&
            !relativeChild.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relativeChild)
          );
        };
        // `filesystem:read` covers the whole OS account, so links may lead out of the
        // root, but not onto a share: Windows signs in to it with the user's credentials.
        const isListable = (root: string, resolved: string) =>
          isSameOrInside(root, resolved)
            ? !path.relative(root, resolved).split(path.sep).includes(".git")
            : !isNetworkPath(resolved) && !resolved.split(path.sep).includes(".git");
        const { root, directory, children, throughSymlink } = yield* Effect.tryPromise({
          try: async () => {
            const refusal = new Error("Directory must not be a network share or inside .git.");
            const root = await NodeFSP.realpath(normalizedCwd);
            const reached = await networkPathReachedBy(path, target.relativePath, {
              from: root,
              allowedRoot: root,
            });
            if (reached !== null || target.relativePath.split("/").includes(".git")) throw refusal;
            const directory = await NodeFSP.realpath(target.absolutePath);
            const relative = path.relative(root, directory);
            if (!isListable(root, directory)) throw refusal;
            return {
              root,
              directory,
              children: await NodeFSP.readdir(directory, { withFileTypes: true }),
              // Git refuses to classify paths beyond a symbolic link.
              throughSymlink: relative !== target.relativePath.split("/").join(path.sep),
            };
          },
          catch: toError,
        });
        // Reject canonical ancestors so "Expand all folders" cannot follow a cycle.
        let visitedFolders: Promise<ReadonlyArray<string>> | undefined;
        const loadVisitedFolders = () =>
          (visitedFolders ??= (async () => {
            const folders = [root];
            let current = normalizedCwd;
            for (const segment of target.relativePath.split("/").filter(Boolean)) {
              current = path.join(current, segment);
              folders.push(await NodeFSP.realpath(current));
            }
            return folders;
          })());
        const linkKinds = new Map(
          yield* Effect.forEach(
            children.filter((child) => child.name !== ".git" && child.isSymbolicLink()),
            (child) =>
              Effect.gen(function* () {
                const linkTarget = yield* resolveLinkTarget(path.join(directory, child.name), {
                  link: true,
                  within: { path, root },
                });
                const realPath = linkTarget?.realPath;
                if (!linkTarget || realPath === undefined || !isListable(root, realPath)) {
                  return undefined;
                }
                if (linkTarget.kind === "file") return "file" as const;
                const folders = yield* Effect.tryPromise({
                  try: loadVisitedFolders,
                  catch: toError,
                });
                return folders.some((folder) => isSameOrInside(realPath, folder))
                  ? undefined
                  : ("directory" as const);
              }).pipe(Effect.map((kind) => [child.name, kind] as const)),
            { concurrency: MAX_PENDING_LINK_TARGET_PROBES },
          ),
        );
        const entries = children.flatMap((child): ProjectEntry[] => {
          if (child.name === ".git") return [];
          const kind = child.isDirectory()
            ? "directory"
            : child.isFile()
              ? "file"
              : linkKinds.get(child.name);
          const entryPath = target.relativePath
            ? `${target.relativePath}/${child.name}`
            : child.name;
          if (kind === undefined || entryPath.trim() === "") return [];
          return [
            {
              path: entryPath,
              kind,
            },
          ];
        });
        const nestedGitRoots = yield* Effect.promise(async () => {
          const roots: Array<string> = [];
          const segments = target.relativePath.split("/").filter(Boolean);
          for (let index = 1; index <= segments.length; index += 1) {
            const candidate = segments.slice(0, index).join("/");
            const dotGit = await NodeFSP.lstat(path.join(normalizedCwd, candidate, ".git")).catch(
              () => null,
            );
            if (dotGit) roots.push(candidate);
          }
          return roots;
        });
        let gitRoot = "";
        let gitPrefix = "";
        // stdin avoids argument limits; ignore classification is optional without git/repositories.
        // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
        const checkIgnore = (paths: ReadonlyArray<string>) =>
          vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: ["-c", "core.fsmonitor=false", "check-ignore", "-z", "--stdin"],
              cwd: path.join(normalizedCwd, gitRoot),
              stdin: `${paths.map((entryPath) => `./${entryPath.slice(gitPrefix.length)}`).join("\0")}\0`,
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: 16 * 1024 * 1024,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
        // Git refuses paths inside a submodule (128) but still answers for nested clones.
        for (const nestedGitRoot of nestedGitRoots) {
          if ((yield* checkIgnore([`${nestedGitRoot}/.git`]))?.exitCode !== 128) continue;
          gitRoot = nestedGitRoot;
          gitPrefix = `${gitRoot}/`;
        }
        const directoryGitPath = target.relativePath.slice(gitPrefix.length);
        // Check ignored folders once to avoid child index lookups; exit 0 guarantees no tracked descendants.
        // Symlinks and glob characters still need per-child checks.
        if (
          entries.length > IGNORE_CHECK_CHUNK_SIZE &&
          directoryGitPath !== "" &&
          !throughSymlink &&
          !/[*?[\\]/.test(directoryGitPath) &&
          (yield* checkIgnore([target.relativePath]))?.exitCode === 0
        ) {
          return {
            entries: entries.map((entry) => ({ ...entry, ignored: true })),
            truncated: false,
          };
        }
        // check-ignore reads each path as a glob pathspec when it looks for tracked files, so
        // `[id]/page.tsx` counts as tracked when `i/page.tsx` is. status takes literal pathspecs.
        const isGlobPath = (entryPath: string) => /[*?[\\]/.test(entryPath);
        const ignored = new Set<string>();
        let plainPaths: string[] = [];
        let plainFileCount = 0;
        for (const entry of entries) {
          if (isGlobPath(entry.path)) continue;
          plainPaths.push(entry.path);
          if (entry.kind === "file") plainFileCount++;
        }
        // check-ignore scans the index per path. A single glob lists only direct tracked files,
        // even at the root. Keep the index for the rest: it can hold skip-worktree .gitignore files.
        if (!throughSymlink && plainFileCount >= MIN_FILES_FOR_TRACKED_LOOKUP) {
          const pathspec = directoryGitPath ? `:(glob)${directoryGitPath}/*` : ":(glob)*";
          const tracked = yield* vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--", pathspec],
              cwd: path.join(normalizedCwd, gitRoot),
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: 1024 * 1024,
              outputMode: "error",
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (tracked?.exitCode === 0 && !tracked.stdoutInvalidUtf8) {
            const trackedPaths = new Set(tracked.stdout.split("\0"));
            plainPaths = plainPaths.filter((p) => !trackedPaths.has(p.slice(gitPrefix.length)));
          }
        }
        for (let offset = 0; offset < plainPaths.length; offset += IGNORE_CHECK_CHUNK_SIZE) {
          const result = yield* checkIgnore(
            plainPaths.slice(offset, offset + IGNORE_CHECK_CHUNK_SIZE),
          );
          if (!result || (result.exitCode !== 0 && result.exitCode !== 1)) break;
          for (const ignoredPath of result.stdout.split("\0")) {
            ignored.add(gitPrefix + ignoredPath.replace(/^\.\//, ""));
          }
        }
        // Pathspecs go in arguments, so batches stay well under Windows' command-line limit.
        const globBatches: Array<Array<string>> = [];
        let batchLength = Infinity;
        for (const entry of entries) {
          if (!isGlobPath(entry.path)) continue;
          const gitPath = entry.path.slice(gitPrefix.length);
          if (batchLength + gitPath.length > 16_000) {
            globBatches.push([]);
            batchLength = 0;
          }
          globBatches.at(-1)?.push(gitPath);
          batchLength += gitPath.length + 1;
        }
        // status prints paths from the repository root, while pathspecs are read from cwd.
        const statusPrefix =
          globBatches.length === 0
            ? undefined
            : yield* vcsProcess
                .run({
                  operation: "WorkspaceEntries.list",
                  command: "git",
                  args: ["rev-parse", "--show-prefix"],
                  cwd: path.join(normalizedCwd, gitRoot),
                  allowNonZeroExit: true,
                  timeoutMs: 10_000,
                })
                .pipe(
                  Effect.map((result) =>
                    result.exitCode === 0 ? result.stdout.replace(/\n$/, "") : undefined,
                  ),
                  Effect.orElseSucceed(() => undefined),
                );
        for (const batch of globBatches) {
          if (statusPrefix === undefined) break;
          // `matching` reports a folder as `name/` only when a rule matches the folder itself.
          const result = yield* vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: [
                "--no-optional-locks",
                "--literal-pathspecs",
                "-c",
                "core.fsmonitor=false",
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--ignored=matching",
                // status.showUntrackedFiles=no would otherwise reject --ignored.
                "--untracked-files=normal",
                "--",
                ...batch,
              ],
              cwd: path.join(normalizedCwd, gitRoot),
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: 16 * 1024 * 1024,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          // A cut-off answer cannot say which paths are missing from it, so leave them unlabelled.
          if (!result || result.exitCode !== 0 || result.stdoutTruncated) continue;
          const ignoredPaths = new Set(
            result.stdout
              .split("\0")
              .filter((record) => record.startsWith(`!! ${statusPrefix}`))
              .map((record) => record.slice(3 + statusPrefix.length)),
          );
          const ignoredFolders = [...ignoredPaths].filter((p) => p.endsWith("/"));
          for (const gitPath of batch) {
            if (
              ignoredPaths.has(gitPath) ||
              ignoredFolders.some((folder) => `${gitPath}/`.startsWith(folder))
            ) {
              ignored.add(gitPrefix + gitPath);
            }
          }
        }
        return {
          entries: entries.map((entry) =>
            ignored.has(entry.path) ? { ...entry, ignored: true } : entry,
          ),
          truncated: false,
        };
      }
      const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
      markSearched(indexKey, yield* Clock.currentTimeMillis);
      return yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.list();
      }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
    },
  );

  const listIgnoredFiles: WorkspaceEntries["Service"]["listIgnoredFiles"] = Effect.fn(
    "WorkspaceEntries.listIgnoredFiles",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    // Filter while streaming so files past any output size stay reachable by search,
    // and keep only the first paths in sort order to bound memory.
    const query = input.query?.toLowerCase() ?? "";
    let paths: Array<string> = [];
    let truncated = false;
    let pending = Buffer.alloc(0);
    const keepSmallest = () => {
      paths = paths.toSorted();
      if (paths.length > IGNORED_FILES_LIMIT) {
        truncated = true;
        paths = paths.slice(0, IGNORED_FILES_LIMIT);
      }
    };
    const onStdoutChunk = (chunk: Uint8Array) => {
      const buffer = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
      let start = 0;
      for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0, start)) {
        const entry = buffer.toString("utf8", start, end);
        start = end + 1;
        if (entry.length > 0 && !entry.endsWith("/") && entry.toLowerCase().includes(query)) {
          paths.push(entry);
          if (paths.length > IGNORED_FILES_LIMIT * 4) keepSmallest();
        }
      }
      pending = buffer.subarray(start);
    };
    // `--directory` reports a folder holding nothing but ignored files as one
    // `name/` entry, which is how `node_modules` and build output drop out.
    const result = yield* vcsProcess
      .run({
        operation: "WorkspaceEntries.listIgnoredFiles",
        command: "git",
        args: [
          "-c",
          "core.fsmonitor=false",
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "--no-empty-directory",
          "-z",
        ],
        cwd: normalizedCwd,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 1,
        outputMode: "truncate",
        onStdoutChunk,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (!result || result.exitCode !== 0) return { files: [], truncated: false };
    keepSmallest();
    const files = yield* Effect.forEach(
      paths,
      (relativePath) =>
        Effect.promise(async () => {
          // lstat: following a link could stall on a slow or remote target.
          const stat = await NodeFSP.lstat(path.join(normalizedCwd, relativePath)).catch(
            () => null,
          );
          return stat?.isFile() ? { path: relativePath, byteLength: stat.size } : null;
        }),
      { concurrency: "unbounded" },
    );
    return {
      files: files.filter((file) => file !== null),
      truncated,
    };
  });

  return WorkspaceEntries.of({ browse, list, listIgnoredFiles, refresh, search, searchContents });
});

export const layer = Layer.effect(WorkspaceEntries, make).pipe(
  Layer.provide(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer),
  Layer.provide(VcsProcess.layer),
);
