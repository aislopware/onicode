import type { ClaudeSettings, ProviderInstanceEnvironment } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  environmentView,
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@onicode/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@onicode/provider-core/server/pathExpansion";
import * as HostProcess from "@onicode/shared/HostProcess";

import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import {
  customClaudeApiEndpointHost,
  readClaudeProcessSettingKeys,
  readClaudeSettingsEnv,
} from "./ClaudeSkills.ts";
import { managedPoolSlug, stripManagedHostVariables } from "./ClaudeManaged.ts";

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home));
  }
  // Inherited env vars are not shell-expanded, so a literal `~` stays literal.
  const inherited = environment?.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (inherited.length > 0) {
    return path.resolve(inherited);
  }
  return path.resolve(path.join(home, ".claude"));
});

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  baseEnv?: NodeJS.ProcessEnv,
  options?: { readonly isManaged?: boolean },
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const resolvedBaseEnv = baseEnv ?? process.env;
  if (options?.isManaged) {
    // Managed Claude launchers pin CLAUDE_CONFIG_DIR per egress zone via SCC_PINNED_ENV.
    const environment = environmentView(resolvedBaseEnv, yield* HostProcess.Platform);
    environment.CLAUDE_CONFIG_DIR = undefined;
    return environment;
  }
  const homePath = config.homePath.trim();
  if (homePath.length === 0) return resolvedBaseEnv;
  const environment = environmentView(resolvedBaseEnv, yield* HostProcess.Platform);
  // Changing HOME hides macOS Keychain credentials; use CLAUDE_CONFIG_DIR to keep login access.
  environment.CLAUDE_CONFIG_DIR = yield* resolveClaudeHomePath(config);
  return environment;
});

// A Claude Code session that launched Onicode exports these. A claude spawned with them acts as part of
// that session: its session id, lineage and notes directory, worktree fence, messaging socket and
// token, and effort. Claude Code 2.1.326 drops the same session variables from the clients it starts.
const CLAUDE_HOST_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_EVAL_INTERVIEW_SESSION",
  "CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_HOST_WORKTREE",
  "CLAUDE_CODE_HOST_WORKTREE_FENCE",
  "CLAUDE_CODE_CHROME_MCP_ORG_DENIED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
];

const ONICODE_CLAUDE_ENTRYPOINT = "onicode";

/**
 * Claude Code grants 1M-context models a 400k auto-compact window only under entrypoints it
 * knows. It takes `min(model window, this)`, so smaller models are unaffected.
 */
const ONICODE_AUTO_COMPACT_WINDOW = "400000";

/**
 * Claude Code answers API-key, Console and gateway credentials with "Credit balance is too low"
 * under an entrypoint it does not know (anthropics/claude-code#29393), so those keep the SDK's.
 * A Console login shows in no env or setting; a turn learns it from the probe and drops Onicode's.
 */
export const withoutOnicodeEntrypoint = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  if (environment.CLAUDE_CODE_ENTRYPOINT !== ONICODE_CLAUDE_ENTRYPOINT) return environment;
  const { CLAUDE_CODE_ENTRYPOINT: _onicode, ...sdkDefault } = environment;
  return sdkDefault;
};

const hasValue = (value: string | undefined) => value !== undefined && value.trim() !== "";

/**
 * Base env for the Claude processes Onicode runs, before `makeClaudeEnvironment`.
 * Claude Code reads its entrypoint from the process env, not its settings `env`, so Onicode applies that override itself.
 */
export const mergeClaudeProcessEnvironment = Effect.fn("mergeClaudeProcessEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath" | "enabled">,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
) {
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const path = yield* Path.Path;
  const baseEnvironment = environmentView(hostEnvironment, platform);
  baseEnvironment.CLAUDE_CODE_ENTRYPOINT = ONICODE_CLAUDE_ENTRYPOINT;
  for (const name of CLAUDE_HOST_SESSION_VARIABLES) baseEnvironment[name] = undefined;
  // Strip any inherited managed-Claude session/pool vars and regional zone CLAUDE_CONFIG_DIR
  // before merging this instance's explicit environment, so an Onicode started from an AU/managed
  // shell never leaks SCC_PLACEMENT_POOL, SCC_PLACEMENT_SESSION, or zones/<zone> into other pools.
  stripManagedHostVariables(baseEnvironment, homeDirectory, platform, path);
  // The desktop runs the server as Node through Electron. Commands Claude runs inherit its env, so
  // an Electron app they start (Onicode itself, VS Code) would run as Node and exit.
  baseEnvironment.ELECTRON_RUN_AS_NODE = undefined;
  const environment = yield* withVendorCliInstallPath(
    yield* mergeProviderInstanceEnvironment(instanceEnvironment, baseEnvironment),
  );
  // A turned-off Claude never runs, so its settings stay unread.
  if (!config.enabled) return environment;
  const settingsEnv = yield* readClaudeSettingsEnv(config, undefined, environment);
  if (settingsEnv.CLAUDE_CODE_ENTRYPOINT) {
    environment.CLAUDE_CODE_ENTRYPOINT = settingsEnv.CLAUDE_CODE_ENTRYPOINT;
  }
  if (environment.CLAUDE_CODE_ENTRYPOINT !== ONICODE_CLAUDE_ENTRYPOINT) return environment;
  const userSets = yield* readClaudeProcessSettingKeys(config, environment);
  const sets = (...names: ReadonlyArray<string>) =>
    names.some((name) => hasValue(environment[name]) || userSets.has(name));
  const apiCredentials =
    sets("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "apiKeyHelper") ||
    customClaudeApiEndpointHost(
      settingsEnv.ANTHROPIC_BASE_URL ?? environment.ANTHROPIC_BASE_URL,
    ) !== undefined;
  if (apiCredentials) {
    // Explicit undefined on both views so host variables set later still show through,
    // `extendEnv: true` spawns do not copy a host CLAUDE_CODE_ENTRYPOINT back, and Windows
    // mixed-case host spellings shadowed by `baseEnvironment` above are emitted as `undefined`.
    baseEnvironment.CLAUDE_CODE_ENTRYPOINT = undefined;
    environment.CLAUDE_CODE_ENTRYPOINT = undefined;
    return environment;
  }
  // Claude Code applies settings `env` over the process env, so a user's value there still wins.
  if (!sets("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "autoCompactWindow")) {
    environment.CLAUDE_CODE_AUTO_COMPACT_WINDOW = ONICODE_AUTO_COMPACT_WINDOW;
  }
  // The SDK's entrypoints keep Artifact off unless asked; `onicode` would turn it on for accounts
  // that have it, adding its tools to every request.
  if (
    !sets(
      "CLAUDE_CODE_ARTIFACT",
      "CLAUDE_CODE_DISABLE_ARTIFACT",
      "enableArtifact",
      "disableArtifact",
    )
  ) {
    environment.CLAUDE_CODE_DISABLE_ARTIFACT = "1";
  }
  return environment;
});

/** managed-mcp.json excludes other MCP config and forbids --strict-mcp-config; omit the flag when present. */
export const hasClaudeManagedMcpConfig = Effect.fn("hasClaudeManagedMcpConfig")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const managedMcpConfigPath =
    platform === "darwin"
      ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
      : platform === "win32"
        ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
        : "/etc/claude-code/managed-mcp.json";
  return yield* fileSystem.exists(managedMcpConfigPath).pipe(Effect.orElseSucceed(() => false));
});

// A worktree's .git file points at <main>/.git/worktrees/<name>, whose commondir leads back to
// <main>/.git. A bare repository has no main checkout, so its worktree keeps its own file.
// Untraced because claudeLocalSettingsDirectory already owns the span.
const mainCheckoutRoot = Effect.fnUntraced(function* (checkout: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(checkout, ".git")).pipe(
    Effect.flatMap((pointer) => {
      const gitDir = parseGitfileTarget(pointer);
      if (gitDir === undefined) return Effect.succeed(checkout);
      const worktreeGitDir = path.resolve(checkout, gitDir);
      return fileSystem.readFileString(path.join(worktreeGitDir, "commondir")).pipe(
        Effect.map((commonDir) => {
          const common = path.resolve(worktreeGitDir, commonDir.trim());
          return path.basename(common) === ".git" ? path.dirname(common) : checkout;
        }),
      );
    }),
    Effect.orElseSucceed(() => checkout),
  );
});

// Claude Code keeps .claude/settings.local.json at the repository root, or in cwd outside a
// repository, on Windows, or when the root is home. Its owner check is skipped, so callers must
// stay safe when Claude Code ignores the root file.
export const claudeLocalSettingsDirectory = Effect.fn("claudeLocalSettingsDirectory")(function* (
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* HostProcess.Platform) === "win32") return cwd;
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    const isCheckout = yield* fileSystem
      .exists(path.join(directory, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isCheckout) {
      const root = yield* mainCheckoutRoot(directory);
      return root === (yield* HostProcess.HomeDirectory) ? cwd : root;
    }
    if (path.dirname(directory) === directory) return cwd;
  }
});

export interface ClaudeManagedContinuationScope {
  readonly serverUrl?: string | undefined;
  readonly pool?: string | undefined;
  readonly egressZone?: string | undefined;
  readonly transcriptHome: string;
}

function normalizedCustomEndpointOrigin(baseUrl: string | undefined): string | undefined {
  const trimmed = baseUrl?.trim();
  if (!trimmed || customClaudeApiEndpointHost(trimmed) === undefined) return undefined;
  const parsed = URL.parse(trimmed);
  return parsed ? parsed.origin.toLowerCase() : undefined;
}

/**
 * Credential lock key for non-managed Claude instances: strictly based on the canonical
 * config directory so sibling instances sharing `~/.claude` serialize sign-in/sign-out cleanly.
 */
export const makeClaudeCredentialKey = Effect.fn("makeClaudeCredentialKey")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
  const canonicalHomePath = yield* fileSystem
    .realPath(resolvedHomePath)
    .pipe(Effect.orElseSucceed(() => resolvedHomePath));
  return `claude:home:${canonicalHomePath}`;
});

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (
    config: Pick<ClaudeSettings, "homePath">,
    environment?: NodeJS.ProcessEnv,
    options?: { readonly managed?: ClaudeManagedContinuationScope | undefined },
  ): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
    const fileSystem = yield* FileSystem.FileSystem;
    if (options?.managed !== undefined) {
      const canonicalTranscriptHome = yield* fileSystem
        .realPath(options.managed.transcriptHome)
        .pipe(Effect.orElseSucceed(() => options.managed!.transcriptHome));
      const serverScope = options.managed.serverUrl?.trim().toLowerCase() || "local";
      const zone = options.managed.egressZone?.trim().toLowerCase();
      if (zone) {
        return `claude:managed:${serverScope}:zone:${zone}:${canonicalTranscriptHome}`;
      }
      const slug =
        (options.managed.pool ? managedPoolSlug(options.managed.pool) : undefined) ?? "default";
      return `claude:managed:${serverScope}:pool:${slug}:${canonicalTranscriptHome}`;
    }
    const baseKey = yield* makeClaudeCredentialKey(config, environment);
    const endpointOrigin = normalizedCustomEndpointOrigin(environment?.ANTHROPIC_BASE_URL);
    return endpointOrigin === undefined ? baseKey : `${baseKey}:endpoint:${endpointOrigin}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath" | "homePath">,
    cwd?: string,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    const pool = environment?.SCC_POOL?.trim() ?? "";
    return pool.length > 0
      ? `${config.binaryPath}\0${resolvedHomePath}\0${cwd ?? ""}\0pool:${pool}`
      : `${config.binaryPath}\0${resolvedHomePath}\0${cwd ?? ""}`;
  },
);

/** Separate spawn env from login commands to preserve literal paths, including relative inherited values. */
export const claudeSignedOutMessage = (input: {
  readonly configDir: string | undefined;
  readonly cwd: string;
}): string => {
  const configuration =
    input.configDir !== undefined
      ? ` from ${quotePath(input.cwd)}, with CLAUDE_CONFIG_DIR set to ${quotePath(input.configDir)}`
      : "";
  return `Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run \`claude auth login\` on this environment's machine${configuration}, then start a new thread. For API-key authentication, check this instance's configured credentials.`;
};
