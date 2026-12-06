import type {
  AgentBrowserUseTarget,
  EnvironmentId,
  ProviderInstanceId,
  ResolvedMcpServer,
  ThreadId,
} from "@onicode/contracts";
import type * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. `"deferred"` lists a core set plus
 * `tool_search` (for clients that reload on `notifications/tools/list_changed`); `"deferred-proxy"`
 * keeps a fixed core set plus `tool_search` (with schemas) and `tool_call` (for clients that
 * freeze their toolbox per turn).
 */
export const MCP_TOOL_EXPOSURE_HEADER = "oni-tool-exposure";

/** Sent by agy's plugin bridge, whose process spawned as one generation lists the stable tool list. */
export const MCP_BRIDGE_HEADER = "oni-mcp-bridge";
export const MCP_BRIDGE_GENERATION_HEADER = "oni-mcp-bridge-generation";
export const AGY_PLUGIN_BRIDGE = "agy-plugin";
/** agy names a plugin's server `<plugin>_<server>`; Onicode's plugin and server are both `onicode`. */
export const ONICODE_PLUGIN_SERVER_NAME = "onicode_onicode";

/** A stdio MCP server the provider launches itself, beside Onicode's HTTP one. */
export interface McpStdioServer {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

export const COMPUTER_MCP_SERVER_NAME = "computer";
export const BROWSER_MCP_SERVER_NAME = "browser";

export type McpToolExposureMode = "deferred" | "deferred-proxy";

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" ? trimmed : undefined;
}

/** A user server left out of a session because environment variables it names aren't set. */
export interface McpLeftOutServer {
  readonly name: string;
  readonly missingVariables: ReadonlyArray<string>;
}

/**
 * An installed, enabled plugin as sessions get it: each adapter builds its provider's copy of
 * `root` (minus MCP declarations, which Onicode serves, and minus disabled skills).
 */
export interface SessionPlugin {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly format: "claude" | "agentPlugins" | "antigravity" | "codex" | "cursor";
  /** The installed copy, read-only. */
  readonly root: string;
  /** Where adapters keep their per-provider copies. */
  readonly viewsRoot: string;
  /** The plugin's writable data folder, kept until uninstall. */
  readonly dataDir: string;
  readonly contentHash: string;
  /** Every file, relative and `/`-separated. */
  readonly files: ReadonlyArray<string>;
  /** Files declaring MCP servers, left out of every copy. */
  readonly mcpFiles: ReadonlyArray<string>;
  /** Rule files, left out of every copy: Onicode's instructions block carries them. */
  readonly ruleFiles: ReadonlyArray<string>;
  /** The MCP servers Onicode serves for it, by the name agents see. */
  readonly mcpServerNames: ReadonlyArray<string>;
  readonly manifestPath?: string;
  /** The manifest declares servers inline, which copies must drop. */
  readonly manifestHasMcp: boolean;
  readonly skills: ReadonlyArray<{ readonly name: string; readonly dir: string }>;
  readonly commands: ReadonlyArray<{ readonly name: string; readonly file: string }>;
  /** The format its hooks are in, or null when it has none. */
  readonly hookFormat: "claude" | "antigravity" | null;
  /** Claude-format hooks, event → matcher groups; empty for other formats. */
  readonly claudeHooks: Readonly<
    Record<
      string,
      ReadonlyArray<{
        readonly matcher?: string;
        readonly hooks: ReadonlyArray<Readonly<Record<string, unknown>>>;
      }>
    >
  >;
}

/**
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. Adapters add the servers next to `onicode` and hide
 * the skills where their provider can.
 */
export interface McpProviderSessionTools {
  /** Enabled servers with secrets materialized, sorted by name. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /** Enabled servers that `servers` lacks, so clients can say why. */
  readonly leftOut?: ReadonlyArray<McpLeftOutServer>;
  /** Enabled plugins, by id; their MCP servers are already in `servers`. */
  readonly plugins?: ReadonlyArray<SessionPlugin>;
  /**
   * Plugins providers installed themselves that Onicode imported, by the provider's id. Sessions
   * turn these copies off through flags, so the agent sees each plugin once, from Onicode.
   */
  readonly nativePluginsOff?: {
    readonly claude: ReadonlyArray<string>;
    readonly codex: ReadonlyArray<string>;
  };
  /**
   * Changes whenever `servers`, `disabledSkills` or `plugins` do, without exposing a
   * secret. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** cua-driver's MCP server, present when this session may drive the machine's desktop apps. */
  readonly computerMcpServer?: McpStdioServer;
  /** obu's MCP server, present when this session browses with obu. */
  readonly browserMcpServer?: McpStdioServer;
  /** Onicode's stdio servers left out because `run_code` drives them; user servers by these names stay masked. */
  readonly suppressedStdioServerNames?: ReadonlyArray<string>;
  /** The browser `browser.*` drives in code mode. Server-internal: providers ignore it. */
  readonly browserUse?: { readonly target: AgentBrowserUseTarget; readonly port: number | null };
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  /**
   * Labs MCP gateway: whether Onicode must sign this routed server in again before it can serve it.
   * Its failed startup then gets a Sign in card, which a plain gateway refusal never shows.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
}

/**
 * The stdio servers a provider launches for this session, each under the name its tools carry.
 * Turning one on is the user's consent, so providers run their tools without a prompt per call.
 */
export const stdioMcpServers = (
  config: Pick<McpProviderSessionConfig, "computerMcpServer" | "browserMcpServer"> | undefined,
): ReadonlyArray<readonly [name: string, server: McpStdioServer]> => [
  ...(config?.computerMcpServer
    ? [[COMPUTER_MCP_SERVER_NAME, config.computerMcpServer] as const]
    : []),
  ...(config?.browserMcpServer
    ? [[BROWSER_MCP_SERVER_NAME, config.browserMcpServer] as const]
    : []),
];

/** The names of {@link stdioMcpServers}: where a tool came from Onicode's own driver. */
export const ownMcpServerNames = (
  config: Pick<McpProviderSessionConfig, "computerMcpServer" | "browserMcpServer"> | undefined,
): ReadonlyArray<string> => stdioMcpServers(config).map(([name]) => name);

/** {@link ownMcpServerNames} plus the suppressed ones: the names a user's server may not take. */
export const ownedStdioServerNames = (
  config:
    | Pick<
        McpProviderSessionConfig,
        "computerMcpServer" | "browserMcpServer" | "suppressedStdioServerNames"
      >
    | undefined,
): ReadonlyArray<string> => [
  ...ownMcpServerNames(config),
  ...(config?.suppressedStdioServerNames ?? []),
];

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}
