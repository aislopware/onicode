import type { RepositoryIdentity, SourceControlProviderError } from "@onicode/contracts";
import { parseGitRemoteHost } from "@onicode/source-control-core/shared/definition";
import { repositoryPathFromRemoteUrl } from "@onicode/source-control-core/server/SourceControlProvider";
import { withoutRemoteUrlCredentials } from "@onicode/shared/cloneUrl";
import { canonicalRepositoryPath, normalizeGitRemoteUrl } from "@onicode/shared/git";
import { isSshRemoteUrl } from "@onicode/shared/sourceControl";
import * as ByteSize from "effect/ByteSize";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  parseConfiguredRemoteUrls,
  preferredRemoteUrl,
  sourceControlDefinitions,
} from "../sourceControl/sourceControlDefinitions.ts";
import { gitVersionAtLeast } from "../vcs/GitVcsDriverCore.ts";
import {
  ceilingDirectoriesEnv,
  explicitBareRepositoryEnv,
  unsetInheritedRepositoryEnv,
} from "../vcs/VcsProcess.ts";
import * as HostProcess from "@onicode/shared/HostProcess";

const DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY = 512;
// Minute-by-minute sweeps need cached hits; clone, publish and PR discovery force refresh.
const DEFAULT_RESOLVED_CACHE_TTL = Duration.minutes(15);
const DEFAULT_UNKNOWN_CACHE_TTL = Duration.minutes(1);
// Pull request reads resolve every project and tracked folder at once, and entries filled
// together expire together; uncapped, that started hundreds of Git processes in one burst.
const GIT_PROCESS_CONCURRENCY = 4;
const MAX_GITFILE_HOPS = 8;
const MAX_GIT_CONFIG_SCAN_BYTES = 1024n * 1024n;
const GIT_CONFIG_INCLUDE_SECTION_RE = /^\s*\[\s*include(?:if)?\b/im;

// Git did not answer (a stalled disk or FUSE mount), so the repository is unknown, not missing.
export class RepositoryIdentityUnavailableError extends Schema.TaggedError<RepositoryIdentityUnavailableError>()(
  "RepositoryIdentityUnavailableError",
  {
    cwd: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Git did not answer while reading the repository identity.";
  }
}

export interface RepositoryIdentityResolverOptions {
  readonly cacheCapacity?: number;
  readonly refine?: (
    identity: RepositoryIdentity,
  ) => Effect.Effect<RepositoryIdentity, SourceControlProviderError>;
}

export class RepositoryIdentityResolver extends Context.Service<
  RepositoryIdentityResolver,
  {
    readonly resolve: (
      cwd: string,
      options?: { readonly refresh?: boolean },
    ) => Effect.Effect<RepositoryIdentity | null, RepositoryIdentityUnavailableError>;
  }
>()("onicode/project/RepositoryIdentityResolver") {}

// Local paths such as GitButler's gb-local=. would give unrelated repos the same identity.
function isLocalRemoteUrl(url: string): boolean {
  if (/^file:/i.test(url)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return false;
  if (/^[a-z]:[\\/]/i.test(url)) return true;
  // Git treats `host:path` as scp-style only when the colon precedes any slash.
  const colonIndex = url.indexOf(":");
  const slashIndex = url.search(/[\\/]/);
  return colonIndex === -1 || (slashIndex !== -1 && slashIndex < colonIndex);
}

function parseRemoteFetchUrls(
  stdout: string,
  configuredUrls: ReadonlyMap<string, string>,
): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    // Git uses a tab before the URL and one space before the direction; both can occur in URLs.
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^([^\t]+)\t(.+) \((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(line);
    if (!match) continue;
    const [, remoteName = "", fetchUrl = "", direction = ""] = match;
    const configuredUrl = configuredUrls.get(remoteName);
    const remoteUrl =
      configuredUrl === undefined ? fetchUrl : preferredRemoteUrl(configuredUrl, fetchUrl);
    if (
      direction !== "fetch" ||
      remoteName.length === 0 ||
      remoteUrl.length === 0 ||
      isLocalRemoteUrl(remoteUrl)
    ) {
      continue;
    }
    // The identity names the remote, not the login used to reach it.
    remotes.set(remoteName, withoutRemoteUrlCredentials(remoteUrl));
  }
  return remotes;
}

// `gh repo set-default` marks one remote with `base`, or with OWNER/REPO when it picked a
// parent repository. gh reads PRs from that repository, so the identity follows the mark when
// a remote fetches it. The locator must name a real remote: review checkouts fetch through it.
function pickMarkedRemote(
  remotes: ReadonlyMap<string, string>,
  resolved: string,
): { readonly remoteName: string; readonly remoteUrl: string } | null {
  const marks = resolved.split("\n").flatMap((line) => {
    const match = /^remote\.(.+)\.gh-resolved\s+(\S+)$/u.exec(line.trim());
    const remoteUrl = match?.[1] === undefined ? undefined : remotes.get(match[1]);
    return match?.[1] && match[2] && remoteUrl
      ? [{ remoteName: match[1], remoteUrl, value: match[2] }]
      : [];
  });
  // gh's choice is ambiguous with several marks; GitHubSourceControlProvider ignores them too.
  const [mark, ...others] = marks;
  if (!mark || others.length > 0) return null;
  if (mark.value === "base") return { remoteName: mark.remoteName, remoteUrl: mark.remoteUrl };
  // Compare hosts with HTTP ports kept: one hostname can serve separate forges on two ports.
  const host = parseGitRemoteHost(mark.remoteUrl)?.host;
  const markedPath = mark.value.toLowerCase();
  const [remoteName, remoteUrl] =
    [...remotes.entries()].find(
      ([, url]) =>
        parseGitRemoteHost(url)?.host === host &&
        normalizeGitRemoteUrl(url).split("/").slice(1).join("/") === markedPath,
    ) ?? [];
  return remoteName && remoteUrl ? { remoteName, remoteUrl } : null;
}

function pickPrimaryRemote(
  remotes: ReadonlyMap<string, string>,
  resolved: string,
): { readonly remoteName: string; readonly remoteUrl: string } | null {
  const marked = pickMarkedRemote(remotes, resolved);
  if (marked) return marked;

  for (const preferredRemoteName of ["upstream", "origin"] as const) {
    const remoteUrl = remotes.get(preferredRemoteName);
    if (remoteUrl) {
      return { remoteName: preferredRemoteName, remoteUrl };
    }
  }

  const [remoteName, remoteUrl] =
    [...remotes.entries()].toSorted(([left], [right]) => left.localeCompare(right))[0] ?? [];
  return remoteName && remoteUrl ? { remoteName, remoteUrl } : null;
}

function repositoryPathOf(canonicalKey: string, remoteUrl: string): string {
  const canonicalPath = canonicalKey.split("/").slice(1).join("/");
  const displayPath = repositoryPathFromRemoteUrl(remoteUrl);
  if (displayPath === null) return canonicalPath;
  // A host that names repositories literally keeps the `.git` the display path drops.
  return (
    [displayPath, `${displayPath}.git`].find(
      (path) => canonicalRepositoryPath(path) === canonicalRepositoryPath(canonicalPath),
    ) ?? canonicalPath
  );
}

// A leading `-` on the user or host would be read by ssh as an option.
const SSH_REMOTE = /^((?:ssh:\/\/)?)((?:[^-@/:][^@/:]*@)?)([A-Za-z0-9][A-Za-z0-9._-]*)([:/].*)$/su;
const SSH_HOST_NAME = /^[a-z0-9][a-z0-9.-]*$/u;
const IPV4 = /^[\d.]+$/u;

// Keys an SSH remote by the host its ssh config alias (`Host github.com-personal`) points at.
// A dotted host may be a forge whose SSH endpoint has another name, so only a public forge
// replaces it. `ssh -G` prints the configuration it would use and opens no connection.
const sshResolvedRemoteUrl = Effect.fn("RepositoryIdentityResolver.sshResolvedRemoteUrl")(
  function* (remoteUrl: string) {
    const match = isSshRemoteUrl(remoteUrl) ? SSH_REMOTE.exec(remoteUrl.trim()) : null;
    if (!match) return remoteUrl;
    const [, scheme = "", user = "", host = "", rest = ""] = match;
    if (sourceControlDefinitions.findByPublicHost(host)) return remoteUrl;
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const result = yield* processRunner
      .run({
        command: "ssh",
        args: ["-G", `${user}${host}`],
        timeout: Duration.seconds(5),
        maxOutputBytes: 64_000,
        outputMode: "truncate",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.option);
    if (result._tag === "None" || result.value.code !== 0) return remoteUrl;
    const lines = result.value.stdout.split("\n");
    const hostName = lines
      .find((line) => line.startsWith("hostname "))
      ?.slice("hostname ".length)
      .trim()
      .toLowerCase();
    const port = lines
      .find((line) => line.startsWith("port "))
      ?.slice("port ".length)
      .trim();
    // Aliases on one self-hosted machine may reach different forges through different ports.
    const nonDefaultPort = port !== undefined && port !== "22";
    if (
      hostName === undefined ||
      (nonDefaultPort && !sourceControlDefinitions.findByPublicHost(hostName)) ||
      !SSH_HOST_NAME.test(hostName) ||
      IPV4.test(hostName) ||
      hostName === host.toLowerCase() ||
      (host.includes(".") && !sourceControlDefinitions.findByPublicHost(hostName))
    ) {
      return remoteUrl;
    }
    return `${scheme}${user}${hostName}${rest}`;
  },
);

function buildRepositoryOrigin(
  originUrl: string | undefined,
  originKeyUrl: string | undefined,
  canonicalKey: string,
): RepositoryIdentity["origin"] {
  if (!originUrl) return undefined;
  const originKey = sourceControlDefinitions.repositoryKeyFromRemote(originKeyUrl ?? originUrl);
  if (originKey === canonicalKey) return undefined;
  const displayName = repositoryPathOf(originKey, originUrl);
  return { canonicalKey: originKey, remoteUrl: originUrl, ...(displayName ? { displayName } : {}) };
}

function buildRepositoryIdentity(input: {
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly keyUrl: string;
  readonly originUrl: string | undefined;
  readonly originKeyUrl: string | undefined;
  readonly rootPath: string;
}): RepositoryIdentity {
  const canonicalKey = sourceControlDefinitions.repositoryKeyFromRemote(input.keyUrl);
  const sourceControlProvider = sourceControlDefinitions.recognizeRemote(input.remoteUrl);
  const repositoryPath = repositoryPathOf(canonicalKey, input.remoteUrl);
  const repositoryPathSegments = repositoryPath.split("/").filter((segment) => segment.length > 0);
  const [owner] = repositoryPathSegments;
  const repositoryName = repositoryPathSegments.at(-1);
  const origin = buildRepositoryOrigin(input.originUrl, input.originKeyUrl, canonicalKey);

  return {
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: input.remoteName,
      remoteUrl: input.remoteUrl,
    },
    rootPath: input.rootPath,
    ...(repositoryPath ? { displayName: repositoryPath } : {}),
    ...(sourceControlProvider ? { provider: sourceControlProvider.kind } : {}),
    ...(owner ? { owner } : {}),
    ...(repositoryName ? { name: repositoryName } : {}),
    ...(origin ? { origin } : {}),
  };
}

class RepositoryIdentityCacheKey extends Data.Class<{
  readonly rootPath: string;
  readonly isBare: boolean;
}> {}

type RootResolution =
  | { readonly _tag: "Found"; readonly cacheKey: RepositoryIdentityCacheKey }
  | { readonly _tag: "NotRepository"; readonly fingerprint: string }
  | { readonly _tag: "Unknown" };

type IdentityResolution =
  | { readonly _tag: "Found"; readonly identity: RepositoryIdentity }
  | { readonly _tag: "NoRemote"; readonly fingerprint: string }
  | { readonly _tag: "Unknown" };

export type Resolution =
  | IdentityResolution
  | Extract<RootResolution, { readonly _tag: "NotRepository" }>;

const readEnvVar = (
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined => {
  if (platform !== "win32") return env[key];
  const upper = key.toUpperCase();
  const matched = Object.keys(env).findLast((name) => name.toUpperCase() === upper);
  return matched === undefined ? undefined : env[matched];
};

const unsetEnvKey = (
  inherited: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const upper = key.toUpperCase();
  return {
    [key]: undefined,
    ...Object.fromEntries(
      Object.keys(inherited)
        .filter((name) => (platform === "win32" ? name.toUpperCase() === upper : name === key))
        .map((name) => [name, undefined]),
    ),
  };
};

const ceilingSeparator = (platform: NodeJS.Platform): string => (platform === "win32" ? ";" : ":");

const validCeiling = (baseDir: Option.Option<string>, platform: NodeJS.Platform): string | null =>
  Option.isSome(baseDir) && !baseDir.value.includes(ceilingSeparator(platform))
    ? baseDir.value
    : null;

const gitEnv = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  baseDir: Option.Option<string>,
): NodeJS.ProcessEnv => {
  const ceiling = validCeiling(baseDir, platform);
  return {
    ...unsetInheritedRepositoryEnv(env, platform),
    // Failures are read by English patterns; LC_ALL overrides LC_MESSAGES, and without LANGUAGE=C
    // Git follows the system language.
    ...unsetEnvKey(env, "LC_ALL", platform),
    LANGUAGE: "C",
    LC_MESSAGES: "C",
    ...explicitBareRepositoryEnv(env, platform),
    ...(ceiling !== null ? ceilingDirectoriesEnv(env, ceiling, platform) : {}),
  };
};

const isNotWorkTreeStderr = (stderr: string): boolean =>
  /not a git repository|must be run in a work tree|cannot use bare repository|safe\.bareRepository/i.test(
    stderr,
  );

const isNotRepositoryStderr = (stderr: string): boolean => /not a git repository/i.test(stderr);

function formatStatInfo(info: FileSystem.File.Info): string {
  const mtimeMs = Option.isSome(info.mtime) ? String(info.mtime.value.getTime()) : "";
  const ino = Option.isSome(info.ino) ? String(info.ino.value) : "";
  return `${info.type}:${String(info.dev)}:${ino}:${String(ByteSize.toBigInt(info.size))}:${mtimeMs}`;
}

const statSignature = (
  fileSystem: FileSystem.FileSystem,
  targetPath: string,
): Effect.Effect<string | null> =>
  fileSystem.stat(targetPath).pipe(
    Effect.map(formatStatInfo),
    Effect.catch((error) =>
      Effect.succeed(
        error.reason._tag === "NotFound" || error.reason._tag === "BadResource" ? "missing" : null,
      ),
    ),
  );

const entrySignature = (
  fileSystem: FileSystem.FileSystem,
  targetPath: string,
  options?: { readonly allowPermissionDenied?: boolean },
): Effect.Effect<string | null> =>
  fileSystem.lstat(targetPath).pipe(
    Effect.flatMap((info) =>
      info.type === "SymbolicLink"
        ? statSignature(fileSystem, targetPath).pipe(
            Effect.map((target) => (target === null ? null : `${formatStatInfo(info)}->${target}`)),
          )
        : Effect.succeed(formatStatInfo(info)),
    ),
    Effect.catch((error) =>
      Effect.succeed(
        error.reason._tag === "NotFound" || error.reason._tag === "BadResource"
          ? "missing"
          : options?.allowPermissionDenied === true && error.reason._tag === "PermissionDenied"
            ? "denied"
            : null,
      ),
    ),
  );

function parseGitDirPointer(content: string): string | null {
  const trimmed = content.replace(/\r?\n$/, "");
  if (!trimmed.startsWith("gitdir:")) return null;
  const target = trimmed.slice("gitdir:".length).replace(/^[ \t]+/, "");
  return target.length > 0 ? target : null;
}

const resolveGitDirs = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cacheKey: RepositoryIdentityCacheKey,
): Effect.fn.Return<{ readonly gitDir: string; readonly gitCommonDir: string } | null> {
  let gitDir = cacheKey.isBare ? cacheKey.rootPath : path.join(cacheKey.rootPath, ".git");
  let foundDir = false;
  for (let hop = 0; hop < MAX_GITFILE_HOPS; hop++) {
    const info = yield* fileSystem.stat(gitDir).pipe(Effect.option);
    if (Option.isNone(info)) return null;
    if (info.value.type === "Directory") {
      foundDir = true;
      break;
    }
    if (info.value.type !== "File") return null;
    const content = yield* fileSystem.readFileString(gitDir).pipe(Effect.option);
    if (Option.isNone(content)) return null;
    const pointer = parseGitDirPointer(content.value);
    if (pointer === null) return null;
    gitDir = path.resolve(path.dirname(gitDir), pointer);
  }
  if (!foundDir) return null;

  const commonDirContent: string | null = yield* fileSystem
    .readFileString(path.join(gitDir, "commondir"))
    .pipe(
      Effect.catch((error) =>
        Effect.succeed(
          error.reason._tag === "NotFound" || error.reason._tag === "BadResource" ? "" : null,
        ),
      ),
    );
  if (commonDirContent === null) return null;
  const commonDirTarget = commonDirContent.replace(/\r?\n$/, "");
  const gitCommonDir = commonDirTarget.length > 0 ? path.resolve(gitDir, commonDirTarget) : gitDir;
  return { gitDir, gitCommonDir };
});

const runGitProbe = (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  cwd: string,
  input: ProcessRunner.ProcessRunInput,
) =>
  processRunner.run({ ...input, timeoutBehavior: "timedOutResult" }).pipe(
    Effect.mapError((cause) => new RepositoryIdentityUnavailableError({ cwd, cause })),
    Effect.filterOrFail(
      (result) => !result.timedOut && result.code !== null,
      () => new RepositoryIdentityUnavailableError({ cwd }),
    ),
  );

const inspectGitConfigFile = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  configPath: string,
): Effect.fn.Return<string | null> {
  const info = yield* fileSystem.stat(configPath).pipe(
    Effect.map((stat): FileSystem.File.Info | "missing" | null => stat),
    Effect.catch((error) =>
      Effect.succeed(
        error.reason._tag === "NotFound" || error.reason._tag === "BadResource"
          ? ("missing" as const)
          : null,
      ),
    ),
  );
  if (info === null) return null;
  if (info === "missing") return "missing";
  if (info.type !== "File" || ByteSize.toBigInt(info.size) > MAX_GIT_CONFIG_SCAN_BYTES) {
    return null;
  }
  const content = yield* fileSystem.readFileString(configPath).pipe(Effect.option);
  if (Option.isNone(content) || GIT_CONFIG_INCLUDE_SECTION_RE.test(content.value)) {
    return null;
  }
  return formatStatInfo(info);
});

function inheritedGitConfigEnvSignature(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  if (readEnvVar(env, "GIT_CONFIG_PARAMETERS", platform)?.trim()) {
    return null;
  }
  const rawCount = readEnvVar(env, "GIT_CONFIG_COUNT", platform)?.trim();
  if (rawCount === undefined || rawCount.length === 0 || rawCount === "0") {
    return "";
  }
  if (!/^\d+$/.test(rawCount)) return null;
  const count = Number(rawCount);
  if (!Number.isSafeInteger(count) || count > 256) return null;
  const entries: Array<string> = [];
  for (let index = 0; index < count; index += 1) {
    const key = readEnvVar(env, `GIT_CONFIG_KEY_${index}`, platform);
    const value = readEnvVar(env, `GIT_CONFIG_VALUE_${index}`, platform);
    if (key === undefined || value === undefined || /^include(?:if)?\./i.test(key.trim())) {
      return null;
    }
    entries.push(`${key}=${value}`);
  }
  return entries.join("\x1f");
}

function globalGitConfigPaths(
  path: Path.Path,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  platform: NodeJS.Platform,
  cwd: string,
): ReadonlyArray<string> | null {
  const explicitGlobal = readEnvVar(env, "GIT_CONFIG_GLOBAL", platform);
  if (explicitGlobal !== undefined) {
    if (
      explicitGlobal.length === 0 ||
      explicitGlobal === "/dev/null" ||
      (platform === "win32" && explicitGlobal.toUpperCase() === "NUL")
    ) {
      return [];
    }
    return [path.resolve(cwd, explicitGlobal)];
  }
  const trimmedHome = homeDir.trim();
  if (trimmedHome.length === 0) return null;
  const xdgConfigHome = readEnvVar(env, "XDG_CONFIG_HOME", platform)?.trim();
  const xdgConfigPath =
    xdgConfigHome && xdgConfigHome.length > 0
      ? path.join(xdgConfigHome, "git", "config")
      : path.join(trimmedHome, ".config", "git", "config");
  return [xdgConfigPath, path.join(trimmedHome, ".gitconfig")];
}

// Fingerprint repository and global config files; `.git` dir mtime and `HEAD` churn during normal
// work. Refuse 15-minute caching when any config includes external files or cannot be verified.
const noRemoteFingerprint = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cacheKey: RepositoryIdentityCacheKey,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  platform: NodeJS.Platform,
): Effect.fn.Return<string | null> {
  const dirs = yield* resolveGitDirs(fileSystem, path, cacheKey);
  if (dirs === null) return null;
  const inheritedConfigSignature = inheritedGitConfigEnvSignature(env, platform);
  if (inheritedConfigSignature === null) return null;
  const globalPaths = globalGitConfigPaths(path, env, homeDir, platform, cacheKey.rootPath);
  if (globalPaths === null) return null;
  const configPaths = [
    path.join(dirs.gitCommonDir, "config"),
    path.join(dirs.gitCommonDir, "config.worktree"),
    ...(dirs.gitDir === dirs.gitCommonDir ? [] : [path.join(dirs.gitDir, "config.worktree")]),
    ...globalPaths,
  ];
  const signatures = yield* Effect.forEach(
    configPaths,
    (configPath) => inspectGitConfigFile(fileSystem, configPath),
    { concurrency: "unbounded" },
  );
  if (signatures.some((signature) => signature === null)) return null;
  return [
    dirs.gitCommonDir,
    dirs.gitDir,
    inheritedConfigSignature,
    ...globalPaths,
    ...signatures,
  ].join("\0");
});

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function ancestorGitPaths(
  path: Path.Path,
  dir: string,
  ceiling: string | null,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  const paths: Array<string> = [];
  let current = dir;
  for (;;) {
    paths.push(path.join(current, ".git"));
    const parent = path.dirname(current);
    if (parent === current) break;
    if (ceiling !== null && samePath(parent, ceiling, platform)) break;
    current = parent;
  }
  return paths;
}

const notRepositoryFingerprint = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  baseDir: Option.Option<string>,
  platform: NodeJS.Platform,
): Effect.fn.Return<string | null> {
  const resolvedCwd = yield* fileSystem
    .realPath(cwd)
    .pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
  const ceiling = validCeiling(baseDir, platform);
  const candidateCeiling =
    ceiling !== null
      ? yield* fileSystem.realPath(ceiling).pipe(Effect.orElseSucceed(() => path.resolve(ceiling)))
      : null;
  const resolvedCeiling =
    candidateCeiling !== null && !candidateCeiling.includes(ceilingSeparator(platform))
      ? candidateCeiling
      : null;
  const cwdKind = yield* fileSystem.stat(resolvedCwd).pipe(
    Effect.map((info) => info.type),
    Effect.catch((error) =>
      Effect.succeed(
        error.reason._tag === "NotFound" || error.reason._tag === "BadResource"
          ? ("missing" as const)
          : null,
      ),
    ),
  );
  if (cwdKind === null) return null;
  if (cwdKind !== "Directory") return `${resolvedCwd}\0${cwdKind}`;
  // An existing HEAD or .git entry means git rejected a broken/partial repository; stay on the
  // short Unknown TTL so in-place repairs (e.g. fixing .git/HEAD or .git/objects) recover quickly.
  const headSignature = yield* entrySignature(fileSystem, path.join(resolvedCwd, "HEAD"));
  if (headSignature !== "missing") return null;
  const ancestorPaths = ancestorGitPaths(path, resolvedCwd, resolvedCeiling, platform);
  const ancestorSignatures = yield* Effect.forEach(
    ancestorPaths,
    (probePath, index) =>
      entrySignature(fileSystem, probePath, { allowPermissionDenied: index > 0 }),
    { concurrency: "unbounded" },
  );
  if (
    ancestorSignatures.some(
      (signature) => signature === null || (signature !== "missing" && signature !== "denied"),
    )
  ) {
    return null;
  }
  return [resolvedCwd, resolvedCeiling ?? "", cwdKind, headSignature, ...ancestorSignatures].join(
    "\0",
  );
});

const resolveRepositoryIdentityCacheKey = Effect.fn("RepositoryIdentityResolver.resolveCacheKey")(
  function* (
    cwd: string,
    baseDir: Option.Option<string>,
  ): Effect.fn.Return<
    RootResolution,
    RepositoryIdentityUnavailableError,
    ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
  > {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const inheritedEnv = yield* HostProcess.Environment;
    const env = gitEnv(inheritedEnv, platform, baseDir);

    // Capture the negative fingerprint before probing so concurrent git init cannot poison the
    // 15-minute NotRepository cache with a post-mutation fingerprint.
    const preFingerprint = yield* notRepositoryFingerprint(
      fileSystem,
      path,
      cwd,
      baseDir,
      platform,
    );
    const finalizeNotRepository = (): Effect.Effect<RootResolution> => {
      if (preFingerprint === null) return Effect.succeed({ _tag: "Unknown" });
      return notRepositoryFingerprint(fileSystem, path, cwd, baseDir, platform).pipe(
        Effect.map((postFingerprint): RootResolution =>
          postFingerprint !== null && postFingerprint === preFingerprint
            ? { _tag: "NotRepository", fingerprint: preFingerprint }
            : { _tag: "Unknown" },
        ),
      );
    };

    // `git -C` cannot enter a missing folder or a file, so every probe below would fail.
    const isFolder = yield* fileSystem.stat(cwd).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.catch((error) =>
        Effect.succeed(error.reason._tag !== "NotFound" && error.reason._tag !== "BadResource"),
      ),
    );
    if (!isFolder) return yield* finalizeNotRepository();

    // git is always a real executable; cmd shell mode would split spaced paths on re-tokenization.
    const topLevelResult = yield* runGitProbe(processRunner, cwd, {
      command: "git",
      args: ["-C", cwd, "rev-parse", "--show-toplevel"],
      env,
    });
    if (topLevelResult.code === 0) {
      // Git appends LF on every platform; a preceding CR belongs to the path.
      const rootPath = topLevelResult.stdout.replace(/\n$/, "");
      return rootPath.length > 0
        ? { _tag: "Found", cacheKey: new RepositoryIdentityCacheKey({ rootPath, isBare: false }) }
        : { _tag: "Unknown" };
    }
    if (!isNotWorkTreeStderr(topLevelResult.stderr)) {
      return { _tag: "Unknown" };
    }

    // Explicit Git directories preserve safe.bareRepository=explicit for both layouts.
    for (const [gitDir, entry] of [
      [".", "HEAD"],
      [".git", ".git"],
    ] as const) {
      // An explicit --git-dir fails unless the folder has this entry; a symlink counts even
      // when its target is missing, as git reads a symlinked HEAD's target text.
      const target = path.join(cwd, entry);
      const hasEntry = yield* fileSystem.exists(target).pipe(
        Effect.flatMap((exists) =>
          exists
            ? Effect.succeed(true)
            : fileSystem.readLink(target).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
        ),
        Effect.orElseSucceed(() => true),
      );
      if (!hasEntry) continue;
      const bareResult = yield* runGitProbe(processRunner, cwd, {
        command: "git",
        args: [
          "-C",
          cwd,
          `--git-dir=${gitDir}`,
          "rev-parse",
          "--is-bare-repository",
          "--absolute-git-dir",
        ],
        env,
      });
      if (bareResult.code !== 0) {
        if (!isNotRepositoryStderr(bareResult.stderr)) {
          return { _tag: "Unknown" };
        }
        continue;
      }

      const [isBare, ...rootLines] = bareResult.stdout.split("\n");
      const rootPath = rootLines.join("\n").replace(/\n$/, "");
      // A checkout's .git directory contains remotes but is not a project root.
      return isBare === "true" && rootPath.length > 0
        ? { _tag: "Found", cacheKey: new RepositoryIdentityCacheKey({ rootPath, isBare: true }) }
        : yield* finalizeNotRepository();
    }
    return yield* finalizeNotRepository();
  },
);

const resolveRepositoryIdentityFromCacheKey = Effect.fn(
  "RepositoryIdentityResolver.resolveFromCacheKey",
)(function* (
  cacheKey: RepositoryIdentityCacheKey,
  baseDir: Option.Option<string>,
): Effect.fn.Return<
  IdentityResolution,
  RepositoryIdentityUnavailableError,
  ProcessRunner.ProcessRunner | FileSystem.FileSystem | Path.Path
> {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const inheritedEnv = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const env = gitEnv(inheritedEnv, platform, baseDir);

  // Capture the config fingerprint before probing so a concurrent `git remote add` cannot be
  // absorbed into a 15-minute NoRemote entry.
  const preFingerprint = yield* noRemoteFingerprint(
    fileSystem,
    path,
    cacheKey,
    inheritedEnv,
    homeDir,
    platform,
  );
  const gitInput = (args: ReadonlyArray<string>) => ({
    command: "git",
    args: ["-C", cacheKey.rootPath, ...(cacheKey.isBare ? ["--git-dir=."] : []), ...args],
    env,
  });
  const runGit = (args: ReadonlyArray<string>) =>
    processRunner.run({ ...gitInput(args), timeoutBehavior: "timedOutResult" }).pipe(Effect.option);
  const [remoteResult, configResult] = yield* Effect.all(
    [
      runGitProbe(processRunner, cacheKey.rootPath, gitInput(["remote", "-v"])),
      runGit(["config", "--get-regexp", "^remote\\..*\\.(url|gh-resolved)$"]),
    ],
    { concurrency: "unbounded" },
  );
  if (remoteResult.code !== 0) {
    return { _tag: "Unknown" };
  }
  if (configResult._tag === "None" || configResult.value.timedOut) {
    return yield* new RepositoryIdentityUnavailableError({ cwd: cacheKey.rootPath });
  }
  if (configResult.value.code !== 0 && configResult.value.code !== 1) {
    return { _tag: "Unknown" };
  }

  // Exits 1 when no key matches.
  const resolved = configResult.value.code === 0 ? configResult.value.stdout : "";
  const version = resolved.split("\n").some((line) => /^remote\.[^ ]+\.url ?$/u.test(line))
    ? yield* runGit(["version"])
    : Option.none();
  const emptyClears = version._tag === "Some" && gitVersionAtLeast(version.value.stdout, 46);
  const remotes = parseRemoteFetchUrls(
    remoteResult.stdout,
    parseConfiguredRemoteUrls(resolved, emptyClears),
  );
  const remote = pickPrimaryRemote(remotes, resolved);
  if (!remote) {
    if (preFingerprint === null) return { _tag: "Unknown" };
    const postFingerprint = yield* noRemoteFingerprint(
      fileSystem,
      path,
      cacheKey,
      inheritedEnv,
      homeDir,
      platform,
    );
    return postFingerprint !== null && postFingerprint === preFingerprint
      ? { _tag: "NoRemote", fingerprint: preFingerprint }
      : { _tag: "Unknown" };
  }
  const originUrl = remotes.get("origin");
  const keyUrl = yield* sshResolvedRemoteUrl(remote.remoteUrl);
  const originKeyUrl =
    originUrl === undefined || originUrl === remote.remoteUrl
      ? keyUrl
      : yield* sshResolvedRemoteUrl(originUrl);
  return {
    _tag: "Found",
    identity: buildRepositoryIdentity({
      ...remote,
      keyUrl,
      originUrl,
      originKeyUrl,
      rootPath: cacheKey.rootPath,
    }),
  };
});

export const make = Effect.fn("RepositoryIdentityResolver.make")(function* (
  options: RepositoryIdentityResolverOptions = {},
) {
  const unboundedRunner = yield* ProcessRunner.ProcessRunner;
  const gitProcesses = yield* Semaphore.make(GIT_PROCESS_CONCURRENCY);
  const processRunner = ProcessRunner.ProcessRunner.of({
    run: flow(unboundedRunner.run, gitProcesses.withPermits(1)),
  });
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Optional only so bare RepositoryIdentityResolver test harnesses build; the server always provides it.
  const baseDir = Option.map(
    yield* Effect.serviceOption(ServerConfig.ServerConfig),
    (config) => config.baseDir,
  );
  const cacheCapacity = options.cacheCapacity ?? DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY;
  const refine = options.refine ?? Effect.succeed;
  const timeToLive = (
    exit: Exit.Exit<RootResolution | IdentityResolution, RepositoryIdentityUnavailableError>,
  ) =>
    Exit.match(exit, {
      onSuccess: (value) =>
        value._tag === "Unknown" ? DEFAULT_UNKNOWN_CACHE_TTL : DEFAULT_RESOLVED_CACHE_TTL,
      onFailure: () => Duration.zero,
    });

  const repositoryRootCache = yield* Cache.makeWith<
    string,
    RootResolution,
    RepositoryIdentityUnavailableError
  >(
    (cwd) =>
      resolveRepositoryIdentityCacheKey(cwd, baseDir).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    { capacity: cacheCapacity, timeToLive },
  );

  const repositoryIdentityCache = yield* Cache.makeWith<
    RepositoryIdentityCacheKey,
    IdentityResolution,
    RepositoryIdentityUnavailableError
  >(
    (cacheKey) =>
      resolveRepositoryIdentityFromCacheKey(cacheKey, baseDir).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.filterOrElse(
          (resolution): resolution is Exclude<IdentityResolution, { readonly _tag: "Found" }> =>
            resolution._tag !== "Found",
          (resolution) =>
            refine(resolution.identity).pipe(
              Effect.orElseSucceed(() => resolution.identity),
              Effect.map((identity): IdentityResolution => ({ _tag: "Found", identity })),
            ),
        ),
      ),
    { capacity: cacheCapacity, timeToLive },
  );

  const getRoot = Effect.fnUntraced(function* (cwd: string, refresh: boolean) {
    if (refresh) {
      yield* Cache.invalidate(repositoryRootCache, cwd);
      return yield* Cache.get(repositoryRootCache, cwd);
    }
    const existing = yield* Cache.getOption(repositoryRootCache, cwd);
    if (Option.isNone(existing)) {
      return yield* Cache.get(repositoryRootCache, cwd);
    }
    const cached = existing.value;
    if (cached._tag === "NotRepository") {
      const currentFingerprint = yield* notRepositoryFingerprint(
        fileSystem,
        path,
        cwd,
        baseDir,
        yield* HostProcess.Platform,
      );
      if (currentFingerprint !== cached.fingerprint) {
        yield* Cache.invalidateWhen(repositoryRootCache, cwd, (value) => value === cached);
        return yield* Cache.get(repositoryRootCache, cwd);
      }
    }
    return cached;
  });

  const getIdentity = Effect.fnUntraced(function* (
    cwd: string,
    root: Extract<RootResolution, { readonly _tag: "Found" }>,
    refresh: boolean,
  ) {
    const { cacheKey } = root;
    if (refresh) {
      yield* Cache.invalidate(repositoryIdentityCache, cacheKey);
      return yield* Cache.get(repositoryIdentityCache, cacheKey);
    }
    const existing = yield* Cache.getOption(repositoryIdentityCache, cacheKey);
    if (Option.isNone(existing)) {
      return yield* Cache.get(repositoryIdentityCache, cacheKey);
    }
    const cached = existing.value;
    if (cached._tag === "NoRemote") {
      const currentFingerprint = yield* noRemoteFingerprint(
        fileSystem,
        path,
        cacheKey,
        yield* HostProcess.Environment,
        yield* HostProcess.HomeDirectory,
        yield* HostProcess.Platform,
      );
      if (currentFingerprint === null) {
        // The repository's Git directory vanished or became unreadable; re-resolve from the root.
        yield* Cache.invalidateWhen(repositoryIdentityCache, cacheKey, (value) => value === cached);
        yield* Cache.invalidateWhen(repositoryRootCache, cwd, (value) => value === root);
        const refreshedRoot = yield* Cache.get(repositoryRootCache, cwd);
        if (refreshedRoot._tag !== "Found") return { _tag: "Unknown" } as const;
        return yield* Cache.get(repositoryIdentityCache, refreshedRoot.cacheKey);
      }
      if (currentFingerprint !== cached.fingerprint) {
        yield* Cache.invalidateWhen(repositoryIdentityCache, cacheKey, (value) => value === cached);
        return yield* Cache.get(repositoryIdentityCache, cacheKey);
      }
    }
    return cached;
  });

  const resolve: RepositoryIdentityResolver["Service"]["resolve"] = Effect.fnUntraced(
    function* (cwd, options) {
      const refresh = options?.refresh === true;
      const root = yield* getRoot(cwd, refresh);
      if (root._tag !== "Found") return null;
      const identity = yield* getIdentity(cwd, root, refresh);
      return identity._tag === "Found" ? identity.identity : null;
    },
  );

  return RepositoryIdentityResolver.of({ resolve });
});

export const layer = Layer.effect(RepositoryIdentityResolver, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);
