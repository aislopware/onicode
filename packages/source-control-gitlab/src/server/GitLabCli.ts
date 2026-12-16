import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";

import {
  GitRefName,
  TrimmedNonEmptyString,
  VcsProcessExitError,
  type SourceControlRepositoryVisibility,
  type VcsError,
  type VcsProcessExitFailureKind,
} from "@onicode/contracts";

import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import { parseGitRemoteHost } from "@onicode/source-control-core/shared/definition";
import * as SourceControlHost from "@onicode/source-control-core/server/SourceControlHost";
import {
  decodeGitLabMergeRequestJson,
  decodeGitLabMergeRequestListJson,
  type NormalizedGitLabMergeRequestRecord,
  withSourceProjectPath,
} from "./gitLabMergeRequests.ts";
import * as SourceControlProvider from "@onicode/source-control-core/server/SourceControlProvider";
import { parseGitLabAuthStatusHosts } from "./gitLabAuthStatus.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const AUTH_STATUS_TIMEOUT_MS = 10_000;
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
// GitLab allows ~1M-character descriptions; glab's JSON escaping (`\u003c`) can grow one sixfold.
const MERGE_REQUEST_LIST_MAX_BYTES = 8_000_000;
const decodeJsonArray = Schema.decodeUnknownExit(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);

const gitLabCliExecutionErrorContext = {
  operation: Schema.Literal("execute"),
  command: Schema.Literal("glab"),
  cwd: Schema.String,
  cause: Schema.Defect(),
};

const gitLabCliDecodeErrorContext = {
  command: Schema.Literal("glab"),
  cwd: Schema.String,
  cause: Schema.Defect(),
};

export class GitLabCliUnavailableError extends Schema.TaggedError<GitLabCliUnavailableError>()(
  "GitLabCliUnavailableError",
  gitLabCliExecutionErrorContext,
) {
  get detail(): string {
    return "GitLab CLI (`glab`) is required but not available on PATH.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabCliAuthenticationError extends Schema.TaggedError<GitLabCliAuthenticationError>()(
  "GitLabCliAuthenticationError",
  gitLabCliExecutionErrorContext,
) {
  get detail(): string {
    return "GitLab CLI is not authenticated. Run `glab auth login` and retry.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabCliRateLimitError extends Schema.TaggedError<GitLabCliRateLimitError>()(
  "GitLabCliRateLimitError",
  gitLabCliExecutionErrorContext,
) {
  get detail(): string {
    return "GitLab API rate limit exceeded.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabMergeRequestNotFoundError extends Schema.TaggedError<GitLabMergeRequestNotFoundError>()(
  "GitLabMergeRequestNotFoundError",
  {
    ...gitLabCliExecutionErrorContext,
    reference: Schema.String,
  },
) {
  get detail(): string {
    return `Merge request ${this.reference} was not found. Check the MR number or URL and try again.`;
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }

  static fromVcsError(
    context: {
      readonly operation: "execute";
      readonly command: "glab";
      readonly cwd: string;
      readonly reference: string;
    },
    error: VcsError,
  ): GitLabCliError {
    if (error._tag === "VcsProcessExitError" && error.failureKind === "not-found") {
      return new GitLabMergeRequestNotFoundError({ ...context, cause: error });
    }

    return GitLabCliCommandError.fromVcsError(
      {
        operation: context.operation,
        command: context.command,
        cwd: context.cwd,
      },
      error,
    );
  }
}

export class GitLabCliCommandError extends Schema.TaggedError<GitLabCliCommandError>()(
  "GitLabCliCommandError",
  { ...gitLabCliExecutionErrorContext, userFacingDetail: Schema.optional(Schema.String) },
) {
  get detail(): string {
    return "GitLab CLI command failed.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }

  static fromVcsError(
    context: {
      readonly operation: "execute";
      readonly command: "glab";
      readonly cwd: string;
    },
    error: VcsError,
  ): GitLabCliError {
    return Match.valueTags(error, {
      VcsProcessSpawnError: (cause) => new GitLabCliUnavailableError({ ...context, cause }),
      VcsProcessExitError: (cause) => {
        switch (cause.failureKind) {
          case "authentication":
            return new GitLabCliAuthenticationError({ ...context, cause });
          case "rate-limited":
            return new GitLabCliRateLimitError({ ...context, cause });
          case "not-found":
          case "command-failed":
          case undefined:
            return new GitLabCliCommandError({ ...context, cause });
        }
      },
      VcsProcessTimeoutError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessStdinWriteError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessOutputReadError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessOutputLimitError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsProcessMissingExitCodeError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsRepositoryDetectionError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsCheckpointStorageError: (cause) => new GitLabCliCommandError({ ...context, cause }),
      VcsUnsupportedOperationError: (cause) => new GitLabCliCommandError({ ...context, cause }),
    });
  }
}

/** GitLab or the network did not answer, a failure a later retry can outlast. */
export class GitLabCliUnreachableError extends Schema.TaggedError<GitLabCliUnreachableError>()(
  "GitLabCliUnreachableError",
  { ...gitLabCliExecutionErrorContext, detailOverride: Schema.optional(Schema.String) },
) {
  get detail(): string {
    return this.detailOverride ?? "GitLab did not answer.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabMergeRequestListDecodeError extends Schema.TaggedError<GitLabMergeRequestListDecodeError>()(
  "GitLabMergeRequestListDecodeError",
  {
    ...gitLabCliDecodeErrorContext,
    operation: Schema.Literal("listMergeRequests"),
  },
) {
  get detail(): string {
    return "GitLab CLI returned invalid MR list JSON.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabMergeRequestDecodeError extends Schema.TaggedError<GitLabMergeRequestDecodeError>()(
  "GitLabMergeRequestDecodeError",
  {
    ...gitLabCliDecodeErrorContext,
    operation: Schema.Literal("getMergeRequest"),
    reference: Schema.String,
  },
) {
  get detail(): string {
    return "GitLab CLI returned invalid merge request JSON.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabRepositoryDecodeError extends Schema.TaggedError<GitLabRepositoryDecodeError>()(
  "GitLabRepositoryDecodeError",
  {
    ...gitLabCliDecodeErrorContext,
    operation: Schema.Literals([
      "getRepositoryCloneUrls",
      "createRepository",
      "getDefaultBranch",
      "createMergeRequest",
    ]),
    repository: Schema.optional(Schema.String),
  },
) {
  get detail(): string {
    return "GitLab CLI returned invalid repository JSON.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabNamespaceDecodeError extends Schema.TaggedError<GitLabNamespaceDecodeError>()(
  "GitLabNamespaceDecodeError",
  {
    ...gitLabCliDecodeErrorContext,
    operation: Schema.Literal("createRepository"),
    namespacePath: Schema.String,
  },
) {
  get detail(): string {
    return "GitLab CLI returned invalid namespace JSON.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitLabMergeRequestBodyReadError extends Schema.TaggedError<GitLabMergeRequestBodyReadError>()(
  "GitLabMergeRequestBodyReadError",
  {
    operation: Schema.Literal("createMergeRequest"),
    command: Schema.Literal("glab"),
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get detail(): string {
    return "The merge request description could not be read.";
  }

  override get message(): string {
    return `GitLab CLI failed in ${this.operation}: ${this.detail}`;
  }
}

export const GitLabCliError = Schema.Union([
  GitLabCliUnavailableError,
  GitLabCliAuthenticationError,
  GitLabCliRateLimitError,
  GitLabMergeRequestNotFoundError,
  GitLabCliCommandError,
  GitLabCliUnreachableError,
  GitLabMergeRequestListDecodeError,
  GitLabMergeRequestDecodeError,
  GitLabRepositoryDecodeError,
  GitLabNamespaceDecodeError,
  GitLabMergeRequestBodyReadError,
]);
export type GitLabCliError = typeof GitLabCliError.Type;

export interface GitLabMergeRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headSha?: string;
  readonly state?: "open" | "closed" | "merged";
  readonly isDraft?: boolean;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly updatedAt?: Option.Option<DateTime.Utc>;
  readonly isCrossRepository?: boolean;
  readonly headRepositoryNameWithOwner?: string | null;
  readonly headRepositoryOwnerLogin?: string | null;
}

export interface GitLabRepositoryCloneUrls {
  readonly nameWithOwner: string;
  readonly url: string;
  readonly sshUrl: string;
}

export class GitLabCli extends Context.Service<
  GitLabCli,
  {
    readonly execute: (input: {
      readonly cwd: string;
      readonly host?: string | undefined;
      /** A host named in the arguments instead of through `host`. See `ENVIRONMENT_TOKEN_VARIABLES`. */
      readonly callerNamedHost?: string | undefined;
      readonly args: ReadonlyArray<string>;
      readonly timeoutMs?: number;
      /** Keeps sensitive payloads out of argv. */
      readonly stdin?: string;
      readonly maxOutputBytes?: number;
    }) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, GitLabCliError>;

    readonly listMergeRequests: (input: {
      readonly cwd: string;
      readonly headSelector: string;
      readonly source?: SourceControlProvider.SourceControlRefSelector;
      readonly state: "open" | "closed" | "merged" | "all";
      readonly limit?: number;
      /** `group/project` to list from instead of the project glab resolves for the checkout. */
      readonly repository?: string;
    }) => Effect.Effect<ReadonlyArray<GitLabMergeRequestSummary>, GitLabCliError>;

    readonly getMergeRequest: (input: {
      readonly cwd: string;
      readonly reference: string;
    }) => Effect.Effect<GitLabMergeRequestSummary, GitLabCliError>;

    readonly getRepositoryCloneUrls: (input: {
      readonly cwd: string;
      readonly repository: string;
    }) => Effect.Effect<GitLabRepositoryCloneUrls, GitLabCliError>;

    readonly createRepository: (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly visibility: SourceControlRepositoryVisibility;
      readonly expectedHost?: string;
    }) => Effect.Effect<GitLabRepositoryCloneUrls, GitLabCliError>;

    readonly createMergeRequest: (input: {
      readonly cwd: string;
      readonly baseBranch: string;
      readonly headSelector: string;
      readonly source?: SourceControlProvider.SourceControlRefSelector;
      readonly target?: SourceControlProvider.SourceControlRefSelector;
      readonly title: string;
      readonly bodyFile: string;
      readonly draft?: boolean;
    }) => Effect.Effect<void, GitLabCliError>;

    readonly getDefaultBranch: (input: {
      readonly cwd: string;
    }) => Effect.Effect<string | null, GitLabCliError>;

    readonly checkoutMergeRequest: (input: {
      readonly cwd: string;
      readonly reference: string;
      readonly force?: boolean;
    }) => Effect.Effect<void, GitLabCliError>;
  }
>()("@onicode/source-control-gitlab/server/GitLabCli") {}

// The create-MR endpoint has no draft attribute; GitLab reads the draft marker from the title.
// Same markers and case rule as glab's `EnsureTitlePrefix`.
const draftTitle = (title: string) =>
  /^\s*(?:\[draft\]|\(draft\)|draft:)/i.test(title) ? title : `Draft: ${title}`;

const RawGitLabRepositoryCloneUrlsSchema = Schema.Struct({
  path_with_namespace: TrimmedNonEmptyString,
  web_url: TrimmedNonEmptyString,
  http_url_to_repo: TrimmedNonEmptyString,
  ssh_url_to_repo: TrimmedNonEmptyString,
});

const RawGitLabDefaultBranchSchema = Schema.Struct({
  default_branch: Schema.optional(Schema.NullOr(GitRefName)),
});

const decodeGitLabMergeRequestProject = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number, path: TrimmedNonEmptyString })),
);

const decodeGitLabProjectPath = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ path_with_namespace: TrimmedNonEmptyString })),
);

const RawGitLabNamespaceSchema = Schema.Struct({
  id: Schema.Number,
});

const decodeGitLabRepositoryCloneUrls = Schema.decodeEffect(
  Schema.fromJsonString(RawGitLabRepositoryCloneUrlsSchema),
);
const decodeGitLabDefaultBranch = Schema.decodeEffect(
  Schema.fromJsonString(RawGitLabDefaultBranchSchema),
);
const decodeGitLabNamespace = Schema.decodeEffect(Schema.fromJsonString(RawGitLabNamespaceSchema));

function normalizeRepositoryCloneUrls(
  raw: typeof RawGitLabRepositoryCloneUrlsSchema.Type,
): GitLabRepositoryCloneUrls {
  return {
    nameWithOwner: raw.path_with_namespace,
    url: raw.web_url,
    sshUrl: raw.ssh_url_to_repo,
  };
}

function stateArgs(state: "open" | "closed" | "merged" | "all"): ReadonlyArray<string> {
  switch (state) {
    case "open":
      return [];
    case "closed":
      return ["--closed"];
    case "merged":
      return ["--merged"];
    case "all":
      return ["--all"];
  }
}

function normalizeHeadSelector(headSelector: string): string {
  const trimmed = headSelector.trim();
  const ownerBranch = /^[^:]+:(.+)$/.exec(trimmed);
  return ownerBranch?.[1]?.trim() || trimmed;
}

function sourceRefName(input: {
  readonly headSelector: string;
  readonly source?: SourceControlProvider.SourceControlRefSelector;
}): string {
  return input.source?.refName ?? normalizeHeadSelector(input.headSelector);
}

function toSummaryWithOptionalUpdatedAt(
  record: GitLabMergeRequestSummary & {
    readonly updatedAt: Option.Option<DateTime.Utc>;
  },
): GitLabMergeRequestSummary {
  const { updatedAt, ...summary } = record;
  return Option.isSome(updatedAt) ? { ...summary, updatedAt } : summary;
}

function parseRepositoryPath(repository: string): {
  readonly namespacePath: string | null;
  readonly projectPath: string;
} {
  const parts: Array<string> = [];
  for (const part of repository.split("/")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      parts.push(trimmed);
    }
  }
  const projectPath = parts.at(-1) ?? repository.trim();
  const namespacePath = parts.length > 1 ? parts.slice(0, -1).join("/") : null;
  return { namespacePath, projectPath };
}

function signedOutRepositoryDetail(repository: string, host: string): string {
  const name = SourceControlProvider.transportSafeSourceControlErrorValue(repository);
  return `Repository ${name} was not found, or ${host} hides it because glab is not signed in there. Run \`glab auth login --hostname ${host}\` and try again.`;
}

function parseRepositoryLookup(repository: string): {
  readonly host: string | null;
  readonly projectPath: string;
} {
  const trimmed = repository.trim();
  if (!/^https?:\/\//i.test(trimmed)) return { host: null, projectPath: repository };
  try {
    const url = new URL(trimmed);
    const projectPath = decodeURIComponent(url.pathname)
      .replace(/\/-(?:\/.*)?$/, "")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.git$/, "");
    return projectPath.length === 0
      ? { host: null, projectPath: repository }
      : { host: url.host, projectPath };
  } catch {
    return { host: null, projectPath: repository };
  }
}

// glab prints a missing project or merge request as a bare 404, and an expired
// OAuth login as an `invalid_grant` refresh failure without suggesting `glab auth login`.
const classifyGlabFailure = (stderr: string): VcsProcessExitFailureKind | null => {
  const normalized = stderr.toLowerCase();
  if (normalized.includes("glab auth login") || normalized.includes("invalid_grant")) {
    return "authentication";
  }

  if (normalized.includes("not found") || normalized.includes("404")) {
    return "not-found";
  }

  return null;
};

// A server error from GitLab or a proxy in front of it, or no connection at all.
const UNREACHABLE =
  /(?:^|glab: |HTTP\/?[\d.]* |status:? )5\d\d\b(?!\/)|dial tcp|connection (?:refused|reset)|i\/o timeout|no such host|TLS handshake timeout|network is unreachable|unexpected EOF/im;

/**
 * These are the login for glab's default host (GITLAB_HOST, GITLAB_URI or GL_HOST, else
 * gitlab.com). glab before 1.126 sends them to any host a command names, so a command for any
 * other host runs without them and falls back to that host's own `glab auth login`. With no host
 * named, glab picks one from the checkout's remotes.
 */
const ENVIRONMENT_TOKEN_VARIABLES = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"] as const;
export const WITHOUT_ENVIRONMENT_TOKEN = Object.fromEntries(
  ENVIRONMENT_TOKEN_VARIABLES.map((name) => [name, ""]),
);

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
// glab also reads a host from a reference without a scheme, such as `//host/group/project/...`.
const URL_REFERENCE = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;

// The authority glab's API calls reach over `apiScheme`, whatever the scheme the host is spelled
// with; an unparseable host matches nothing.
const hostOf = (value: string, apiScheme: "http" | "https") => {
  try {
    return new URL(`${apiScheme}://${value.trim().replace(URL_SCHEME, "")}`).host;
  } catch {
    return undefined;
  }
};

// A per-host api_protocol in glab's config is not read; there, explicit ports still differ.
const apiSchemeOf = (environment: NodeJS.ProcessEnv) =>
  environment.GLAB_API_PROTOCOL?.trim().toLowerCase() === "http" ? "http" : "https";

const httpRemoteHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
};

/** glab's default host as `hostOf` spells it, or undefined when it does not parse. */
export const defaultHost = (environment: NodeJS.ProcessEnv) =>
  // Like glab, the first set variable wins, even a blank one.
  hostOf(
    [environment.GITLAB_HOST, environment.GITLAB_URI, environment.GL_HOST].find(Boolean) ??
      "gitlab.com",
    apiSchemeOf(environment),
  );

/** Whether the environment token is the login for `host`. */
export const isDefaultHost = (host: string, environment: NodeJS.ProcessEnv) => {
  const fallback = defaultHost(environment);
  return fallback !== undefined && hostOf(host, apiSchemeOf(environment)) === fallback;
};

export const hasEnvironmentToken = (environment: NodeJS.ProcessEnv) =>
  ENVIRONMENT_TOKEN_VARIABLES.some((name) => environment[name]?.trim());

const GLAB_USE_KEYRING_TRUE = /^(?:"true"|'true'|true)(?:\s+#.*)?$/i;
const GLAB_USE_KEYRING_FALSE = /^(?:"false"|'false'|false)(?:\s+#.*)?$/i;
const GLAB_KEY_VALUE_LINE = /^(\s*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^#\s].*?):(?:\s+(.*))?$/;

function stripTrailingSlashes(value: string): string {
  return value.replace(/[\\/]+$/, "");
}

function unquoteYamlKey(key: string): string {
  const trimmed = key.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeGlabHost(value: string, apiScheme: "http" | "https"): string {
  return hostOf(value, apiScheme) ?? value.trim().toLowerCase();
}

function glabConfigUsesKeyring(
  content: string,
  targetHost: string | undefined,
  apiScheme: "http" | "https",
): boolean {
  const normalizedTarget =
    targetHost !== undefined && targetHost.trim() !== ""
      ? normalizeGlabHost(targetHost, apiScheme)
      : undefined;
  let inHosts = false;
  let hostsIndent = -1;
  let currentHost: string | undefined;
  let hostIndent = -1;
  let globalUseKeyring = false;
  let anyHostUseKeyring = false;
  let targetHostMatched = false;
  let targetHostUseKeyring: boolean | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = GLAB_KEY_VALUE_LINE.exec(rawLine);
    if (!match) continue;
    const indent = (match[1] ?? "").length;
    const key = unquoteYamlKey(match[2] ?? "");
    const value = (match[3] ?? "").trim();

    if (inHosts && indent <= hostsIndent) {
      inHosts = false;
      currentHost = undefined;
      hostIndent = -1;
    }
    if (!inHosts) {
      if (key === "hosts" && (value === "" || value.startsWith("#"))) {
        inHosts = true;
        hostsIndent = indent;
      } else if (key === "use_keyring") {
        if (GLAB_USE_KEYRING_TRUE.test(value)) {
          globalUseKeyring = true;
        } else if (GLAB_USE_KEYRING_FALSE.test(value)) {
          globalUseKeyring = false;
        }
      }
      continue;
    }
    if (hostIndent === -1 || indent <= hostIndent) {
      currentHost = normalizeGlabHost(key, apiScheme);
      hostIndent = indent;
      if (normalizedTarget !== undefined && currentHost === normalizedTarget) {
        targetHostMatched = true;
      }
      continue;
    }
    if (key === "use_keyring") {
      if (GLAB_USE_KEYRING_TRUE.test(value)) {
        anyHostUseKeyring = true;
        if (normalizedTarget !== undefined && currentHost === normalizedTarget) {
          targetHostUseKeyring = true;
        }
      } else if (
        GLAB_USE_KEYRING_FALSE.test(value) &&
        normalizedTarget !== undefined &&
        currentHost === normalizedTarget
      ) {
        targetHostUseKeyring = false;
      }
    }
  }
  if (normalizedTarget !== undefined) {
    return targetHostMatched ? (targetHostUseKeyring ?? globalUseKeyring) : globalUseKeyring;
  }
  return anyHostUseKeyring || globalUseKeyring;
}

function hasEffectiveEnvironmentToken(
  baseEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
): boolean {
  return ENVIRONMENT_TOKEN_VARIABLES.some((name) => {
    const value =
      overrides !== undefined && Object.hasOwn(overrides, name) ? overrides[name] : baseEnv[name];
    return Boolean(value?.trim());
  });
}

function glabConfigPaths(
  baseEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
  homeDirectory: string,
): ReadonlyArray<string> {
  const read = (name: string) =>
    (overrides !== undefined && Object.hasOwn(overrides, name)
      ? overrides[name]
      : baseEnv[name]
    )?.trim();
  const glabConfigDir = read("GLAB_CONFIG_DIR");
  if (glabConfigDir) return [`${stripTrailingSlashes(glabConfigDir)}/config.yml`];
  const xdgConfigHome = read("XDG_CONFIG_HOME");
  const home = stripTrailingSlashes(homeDirectory);
  return [
    ...(xdgConfigHome ? [`${stripTrailingSlashes(xdgConfigHome)}/glab-cli/config.yml`] : []),
    `${home}/.config/glab-cli/config.yml`,
    `${home}/Library/Application Support/glab-cli/config.yml`,
  ];
}

/**
 * On macOS, `glab` with `use_keyring: true` spawns `/usr/bin/security` with a 3s timeout on every
 * command; while the login keychain is locked each call leaks a SecurityAgent prompt into securityd.
 */
export const readGlabMacOsKeychainBlockStatus = Effect.fn("GitLabCli.readMacOsKeychainBlockStatus")(
  function* (
    overrides: NodeJS.ProcessEnv | undefined,
    targetHost: string | undefined,
    readKeychainStatus: Effect.Effect<MacOsKeychain.MacOsKeychainStatus>,
  ) {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin") return null;
    const environment = yield* HostProcess.Environment;
    if (hasEffectiveEnvironmentToken(environment, overrides)) return null;
    const status = yield* readKeychainStatus;
    if (status === "unlocked") return null;
    const fileSystem = yield* FileSystem.FileSystem;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const apiScheme = apiSchemeOf(environment);
    // Check every candidate config file so a leftover non-keyring file cannot mask an active keyring one.
    for (const configPath of glabConfigPaths(environment, overrides, homeDirectory)) {
      const content = yield* fileSystem
        .readFileString(configPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (content !== undefined && glabConfigUsesKeyring(content, targetHost, apiScheme)) {
        return status;
      }
    }
    return null;
  },
);

/** @public */
export const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const readKeychainStatus = yield* MacOsKeychain.captureDefaultKeychainStatus;
  const apiScheme = apiSchemeOf(environment);
  const defaultGitLabHost = defaultHost(environment);
  const defaultHostname = defaultGitLabHost?.replace(/:\d+$/, "");

  const keychainBlockStatus = (
    overrides: NodeJS.ProcessEnv | undefined,
    targetHost: string | undefined,
  ) =>
    readGlabMacOsKeychainBlockStatus(overrides, targetHost, readKeychainStatus).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, environment),
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );

  const environmentTokenFor = (namedHost: string) =>
    isDefaultHost(namedHost, environment) ? {} : WITHOUT_ENVIRONMENT_TOKEN;

  // With no host named, glab picks one from the checkout's remotes.
  const checkoutHasOtherHost = (cwd: string) =>
    process
      .run({
        operation: "GitLabCli.remotes",
        command: "git",
        args: ["remote", "-v"],
        cwd,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result) =>
          result.stdout.split("\n").some((line) => {
            const url = line.trim().split(/\s+/)[1] ?? "";
            // An HTTP(S) remote's port is the web server's, so it must match like a named host.
            if (/^https?:\/\//i.test(url)) return httpRemoteHost(url) !== defaultGitLabHost;
            const remote = parseGitRemoteHost(url);
            return remote !== null && remote.hostname !== defaultHostname;
          }),
        ),
        Effect.orElseSucceed(() => true),
      );

  const environmentTokenForRun = (input: Parameters<GitLabCli["Service"]["execute"]>[0]) => {
    const named = [input.host, input.callerNamedHost].filter((host) => host !== undefined);
    if (named.length > 0) {
      return Effect.succeed(
        named.every((host) => isDefaultHost(host, environment)) ? {} : WITHOUT_ENVIRONMENT_TOKEN,
      );
    }
    if (!hasEnvironmentToken(environment)) return Effect.succeed({});
    // With no default host, no checkout host can be the token's.
    if (defaultGitLabHost === undefined) return Effect.succeed(WITHOUT_ENVIRONMENT_TOKEN);
    return checkoutHasOtherHost(input.cwd).pipe(
      Effect.map((other) => (other ? WITHOUT_ENVIRONMENT_TOKEN : {})),
    );
  };

  // GitLab answers a signed-out read of a private project with the 404 of a missing one.
  const signedIn = (cwd: string, host: string) => {
    const env = environmentTokenFor(host);
    return keychainBlockStatus(env, host).pipe(
      Effect.flatMap((blockedStatus) =>
        blockedStatus !== null
          ? Effect.succeed(true)
          : process
              .run({
                operation: "GitLabCli.authStatus",
                command: "glab",
                args: ["auth", "status", "--hostname", host],
                cwd,
                env,
                allowNonZeroExit: true,
                timeoutMs: AUTH_STATUS_TIMEOUT_MS,
              })
              .pipe(
                Effect.map((result) =>
                  parseGitLabAuthStatusHosts(`${result.stdout}\n${result.stderr}`).some(
                    (entry) =>
                      entry.account !== null &&
                      hostOf(entry.host, apiScheme) === hostOf(host, apiScheme),
                  ),
                ),
                Effect.orElseSucceed(() => true),
              ),
      ),
    );
  };

  const run = (
    input: Parameters<GitLabCli["Service"]["execute"]>[0],
    mapError: (error: VcsError) => GitLabCliError,
  ) =>
    Effect.flatMap(environmentTokenForRun(input), (token) => {
      const env = {
        // glab may otherwise prefer a different checkout remote.
        ...(input.host === undefined ? {} : { GITLAB_HOST: input.host }),
        ...token,
      };
      const targetHost = input.host ?? input.callerNamedHost;
      return keychainBlockStatus(env, targetHost).pipe(
        Effect.flatMap((blockedStatus) => {
          if (blockedStatus !== null) {
            const error = new MacOsKeychain.MacOsKeychainBlockedError({
              status: blockedStatus,
              subject: "GitLab CLI credentials",
            });
            return Effect.fail(
              new GitLabCliUnreachableError({
                operation: "execute",
                command: "glab",
                cwd: input.cwd,
                cause: error,
                detailOverride: error.message,
              }),
            );
          }
          // The error keeps no stderr, so an unreachable GitLab is recognised while stderr is at hand.
          let unreachable = false;
          return process
            .run({
              operation: "GitLabCli.execute",
              command: "glab",
              args: input.args,
              cwd: input.cwd,
              env,
              classifyFailure: (stderr) => {
                const failureKind = classifyGlabFailure(stderr);
                // Not found, sign-in and rate limits keep their meaning.
                unreachable = failureKind === null && UNREACHABLE.test(stderr);
                return failureKind;
              },
              notFoundDetail: "Merge request not found.",
              timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
              ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
              ...(input.maxOutputBytes === undefined
                ? {}
                : { maxOutputBytes: input.maxOutputBytes }),
            })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "VcsProcessTimeoutError" ||
                (unreachable && error._tag === "VcsProcessExitError")
                  ? new GitLabCliUnreachableError({
                      operation: "execute",
                      command: "glab",
                      cwd: input.cwd,
                      cause: error,
                    })
                  : mapError(error),
              ),
            );
        }),
      );
    });

  const execute: GitLabCli["Service"]["execute"] = (input) =>
    run(input, (error) =>
      GitLabCliCommandError.fromVcsError(
        { operation: "execute", command: "glab", cwd: input.cwd },
        error,
      ),
    );

  const executeMergeRequest = (input: {
    readonly cwd: string;
    readonly reference: string;
    readonly args: ReadonlyArray<string>;
  }) =>
    run(
      // glab reads the host from a merge request URL, so a URL names its host.
      URL_REFERENCE.test(input.reference.trim())
        ? { ...input, callerNamedHost: input.reference }
        : input,
      (error) =>
        GitLabMergeRequestNotFoundError.fromVcsError(
          {
            operation: "execute",
            command: "glab",
            cwd: input.cwd,
            reference: input.reference,
          },
          error,
        ),
    );

  // glab's MR JSON names a fork's source project only by `source_project_id`.
  const resolveSourceProjectPaths = Effect.fn("GitLabCli.resolveSourceProjectPaths")(function* (
    cwd: string,
    records: ReadonlyArray<NormalizedGitLabMergeRequestRecord>,
    paths: Map<number, string | null>,
  ) {
    const ids = new Set<number>();
    for (const record of records) {
      const id = record.unresolvedSourceProjectId;
      if (id !== undefined && !paths.has(id)) ids.add(id);
    }
    yield* Effect.forEach(
      ids,
      (id) =>
        execute({ cwd, args: ["api", `projects/${id}`] }).pipe(
          Effect.flatMap((result) => decodeGitLabProjectPath(result.stdout.trim())),
          Effect.map((project) => project.path_with_namespace),
          Effect.orElseSucceed(() => null),
          Effect.map((path) => void paths.set(id, path)),
        ),
      { concurrency: 8, discard: true },
    );
    return records.map((record) =>
      record.unresolvedSourceProjectId === undefined
        ? record
        : withSourceProjectPath(record, paths.get(record.unresolvedSourceProjectId) ?? null),
    );
  });

  return GitLabCli.of({
    execute,
    listMergeRequests: Effect.fn("GitLabCli.listMergeRequests")(function* (input) {
      const limit = input.limit ?? 20;
      let pageSize = limit;
      let page = 1;
      const items: GitLabMergeRequestSummary[] = [];
      const sourceProjectPaths = input.source?.owner ? new Map<number, string | null>() : null;
      while (items.length < limit) {
        // `glab mr list --repo` resolves a bare path on glab's default host; `glab api` keeps
        // the checkout's host, and lists the same JSON.
        const args =
          input.repository === undefined
            ? [
                "mr",
                "list",
                "--source-branch",
                sourceRefName(input),
                ...stateArgs(input.state),
                "--per-page",
                String(pageSize),
                ...(page > 1 ? ["--page", String(page)] : []),
                "--output",
                "json",
              ]
            : [
                "api",
                `projects/${encodeURIComponent(input.repository)}/merge_requests?${new URLSearchParams(
                  {
                    source_branch: sourceRefName(input),
                    state: input.state === "open" ? "opened" : input.state,
                    per_page: String(pageSize),
                    page: String(page),
                  },
                )}`,
              ];
        const result = yield* execute({
          cwd: input.cwd,
          args,
          maxOutputBytes: MERGE_REQUEST_LIST_MAX_BYTES,
        });
        if (result.stdoutTruncated && pageSize > 1) {
          pageSize = Math.max(1, Math.floor(pageSize / 2));
          page = 1;
          items.length = 0;
          continue;
        }
        const raw = result.stdout.trim();
        if (raw.length === 0) break;
        const decoded = decodeGitLabMergeRequestListJson(raw);
        if (result.stdoutTruncated || !Result.isSuccess(decoded)) {
          return yield* new GitLabMergeRequestListDecodeError({
            operation: "listMergeRequests",
            command: "glab",
            cwd: input.cwd,
            cause: Result.isFailure(decoded) ? decoded.failure : "MR list output was truncated",
          });
        }
        // Only a fork head can match a fork's merge request, so other lookups skip the API calls.
        const records = sourceProjectPaths
          ? yield* resolveSourceProjectPaths(input.cwd, decoded.success, sourceProjectPaths)
          : decoded.success;
        items.push(...records.map(toSummaryWithOptionalUpdatedAt));
        // Count raw entries: the decoder drops invalid ones, which would end paging early.
        const entries = decodeJsonArray(raw);
        if (
          page * pageSize >= limit ||
          (Exit.isSuccess(entries) && entries.value.length < pageSize)
        ) {
          break;
        }
        page += 1;
      }
      return items.slice(0, limit);
    }),
    getMergeRequest: Effect.fn("GitLabCli.getMergeRequest")(function (input) {
      return executeMergeRequest({
        cwd: input.cwd,
        reference: input.reference,
        args: ["mr", "view", "--output", "json", "--", input.reference],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          Effect.sync(() => decodeGitLabMergeRequestJson(raw)).pipe(
            Effect.flatMap((decoded) => {
              if (!Result.isSuccess(decoded)) {
                return Effect.fail(
                  new GitLabMergeRequestDecodeError({
                    operation: "getMergeRequest",
                    command: "glab",
                    cwd: input.cwd,
                    reference: input.reference,
                    cause: decoded.failure,
                  }),
                );
              }

              return resolveSourceProjectPaths(input.cwd, [decoded.success], new Map()).pipe(
                Effect.map(([record]) => toSummaryWithOptionalUpdatedAt(record!)),
              );
            }),
          ),
        ),
      );
    }),
    getRepositoryCloneUrls: Effect.fn("GitLabCli.getRepositoryCloneUrls")(function (input) {
      const { host, projectPath } = parseRepositoryLookup(input.repository);
      return execute({
        cwd: input.cwd,
        ...(host === null ? {} : { callerNamedHost: host }),
        args: [
          "api",
          ...(host === null ? [] : ["--hostname", host]),
          `projects/${encodeURIComponent(projectPath)}`,
        ],
      }).pipe(
        Effect.catch((error) => {
          if (
            error._tag !== "GitLabCliCommandError" ||
            !isVcsProcessExitError(error.cause) ||
            error.cause.failureKind !== "not-found"
          )
            return Effect.fail(error);
          const cause = error.cause;
          const checkedHost = host ?? defaultGitLabHost;
          return (
            checkedHost === undefined ? Effect.succeed(true) : signedIn(input.cwd, checkedHost)
          ).pipe(
            Effect.flatMap((isSignedIn) =>
              Effect.fail(
                new GitLabCliCommandError({
                  ...error,
                  cause,
                  userFacingDetail:
                    isSignedIn || checkedHost === undefined
                      ? SourceControlProvider.repositoryNotFoundDetail(input.repository)
                      : signedOutRepositoryDetail(input.repository, checkedHost),
                }),
              ),
            ),
          );
        }),
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitLabRepositoryCloneUrls(raw).pipe(
            Effect.mapError(
              (cause) =>
                new GitLabRepositoryDecodeError({
                  operation: "getRepositoryCloneUrls",
                  command: "glab",
                  cwd: input.cwd,
                  repository: input.repository,
                  cause,
                }),
            ),
          ),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      );
    }),
    createRepository: Effect.fn("GitLabCli.createRepository")(function (input) {
      const { namespacePath, projectPath } = parseRepositoryPath(input.repository);
      // glab rejects ports and IPv6 in --hostname but accepts them in GITLAB_HOST.
      const useEnvironment = input.expectedHost?.includes(":");
      const api =
        input.expectedHost && !useEnvironment ? ["api", "--hostname", input.expectedHost] : ["api"];
      // Pinning the default must not relax the checkout's environment-token precautions.
      const target = {
        cwd: input.cwd,
        host: useEnvironment ? input.expectedHost : undefined,
        callerNamedHost: input.expectedHost === defaultGitLabHost ? undefined : input.expectedHost,
      };
      const namespaceId: Effect.Effect<number | null, GitLabCliError> = namespacePath
        ? execute({
            ...target,
            args: [...api, `namespaces/${encodeURIComponent(namespacePath)}`],
          }).pipe(
            Effect.map((result) => result.stdout.trim()),
            Effect.flatMap((raw) =>
              decodeGitLabNamespace(raw).pipe(
                Effect.mapError(
                  (cause) =>
                    new GitLabNamespaceDecodeError({
                      operation: "createRepository",
                      command: "glab",
                      cwd: input.cwd,
                      namespacePath,
                      cause,
                    }),
                ),
              ),
            ),
            Effect.map((namespace) => namespace.id),
          )
        : Effect.succeed(null);

      return namespaceId.pipe(
        Effect.flatMap((resolvedNamespaceId) =>
          execute({
            ...target,
            args: [
              ...api,
              "--method",
              "POST",
              "projects",
              "--raw-field",
              `path=${projectPath}`,
              "--raw-field",
              `name=${projectPath}`,
              "--raw-field",
              `visibility=${input.visibility}`,
              ...(resolvedNamespaceId === null
                ? []
                : ["--raw-field", `namespace_id=${resolvedNamespaceId}`]),
            ],
          }),
        ),
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitLabRepositoryCloneUrls(raw).pipe(
            Effect.mapError(
              (cause) =>
                new GitLabRepositoryDecodeError({
                  operation: "createRepository",
                  command: "glab",
                  cwd: input.cwd,
                  repository: input.repository,
                  cause,
                }),
            ),
          ),
        ),
        Effect.map(normalizeRepositoryCloneUrls),
      );
    }),
    createMergeRequest: Effect.fn("GitLabCli.createMergeRequest")(function* (input) {
      // A confined glab (Snap) has a private /tmp, so it cannot open the server's body file.
      const description = yield* fileSystem.readFileString(input.bodyFile).pipe(
        Effect.mapError(
          (cause) =>
            new GitLabMergeRequestBodyReadError({
              operation: "createMergeRequest",
              command: "glab",
              cwd: input.cwd,
              cause,
            }),
        ),
      );
      let project = ":fullpath";
      let targetProjectId: number | undefined;
      if (input.source?.repository || input.source?.owner) {
        const result = yield* execute({ cwd: input.cwd, args: ["api", "projects/:fullpath"] });
        const targetProject = yield* decodeGitLabMergeRequestProject(result.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new GitLabRepositoryDecodeError({
                operation: "createMergeRequest",
                command: "glab",
                cwd: input.cwd,
                cause,
              }),
          ),
        );
        project = encodeURIComponent(
          input.source.repository ?? `${input.source.owner}/${targetProject.path}`,
        );
        targetProjectId = targetProject.id;
      }
      yield* execute({
        cwd: input.cwd,
        args: [
          "api",
          "--method",
          "POST",
          `projects/${project}/merge_requests`,
          "--raw-field",
          `source_branch=${sourceRefName(input)}`,
          "--raw-field",
          `target_branch=${input.target?.refName ?? input.baseBranch}`,
          ...(targetProjectId === undefined
            ? []
            : ["--raw-field", `target_project_id=${targetProjectId}`]),
          "--raw-field",
          `title=${input.draft === true ? draftTitle(input.title) : input.title}`,
          "--field",
          "description=@-",
        ],
        stdin: description,
      });
    }),
    getDefaultBranch: Effect.fn("GitLabCli.getDefaultBranch")(function (input) {
      return execute({
        cwd: input.cwd,
        args: ["api", "projects/:fullpath"],
      }).pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.flatMap((raw) =>
          decodeGitLabDefaultBranch(raw).pipe(
            Effect.mapError(
              (cause) =>
                new GitLabRepositoryDecodeError({
                  operation: "getDefaultBranch",
                  command: "glab",
                  cwd: input.cwd,
                  cause,
                }),
            ),
          ),
        ),
        Effect.map((value) => value.default_branch ?? null),
      );
    }),
    checkoutMergeRequest: Effect.fn("GitLabCli.checkoutMergeRequest")(function (input) {
      return executeMergeRequest({
        cwd: input.cwd,
        reference: input.reference,
        args: ["mr", "checkout", "--", input.reference],
      }).pipe(Effect.asVoid);
    }),
  });
});

export const layer = Layer.effect(GitLabCli, make);
