import type {
  AgentBrowserUseTarget,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ResolvedMcpServer,
  ThreadId,
} from "@onicode/contracts";
import type * as Effect from "effect/Effect";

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

/** A user server left out of a session because environment variables it names aren't set. */
export interface McpLeftOutServer {
  readonly name: string;
  readonly missingVariables: ReadonlyArray<string>;
}

/** An enabled Onicode skill a session gets, from the store in `<userdata>/skills`. */
export interface OnicodeSessionSkill {
  readonly slug: string;
  /** The name agents invoke it with. */
  readonly name: string;
  readonly description?: string;
  /** The skill's folder, holding its SKILL.md. */
  readonly directory: string;
  /** Changes whenever any of its files do. */
  readonly contentHash: string;
  /**
   * Linked from a provider's own folder: the drivers that load it themselves, which Onicode
   * leaves it out for so each agent sees it once.
   */
  readonly nativeTo?: ReadonlyArray<string>;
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
  /** Onicode's own skills the thread has on, sorted by name; switched-off ones are left out. */
  readonly onicodeSkills?: ReadonlyArray<OnicodeSessionSkill>;
  /**
   * Trusted repository servers left out because they run a workspace file and the thread is not
   * in Full access.
   */
  readonly fullAccessOnly?: ReadonlyArray<string>;
  /**
   * Names in the session folder's `.mcp.json`. Onicode never lets an agent start them from the
   * file; the ones the user trusted reach it as `servers`.
   */
  readonly repositoryMcpServerNames?: ReadonlyArray<string>;
  /** Enabled plugins, by id; their MCP servers are already in `servers`. */
  readonly plugins?: ReadonlyArray<SessionPlugin>;
  /** Servers of the agent's own config the session skips, sorted; absent means none. */
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  /**
   * Plugins providers installed themselves that Onicode imported, by the provider's id. Sessions
   * turn these copies off through flags, so the agent sees each plugin once, from Onicode.
   */
  readonly nativePluginsOff?: {
    readonly claude: ReadonlyArray<string>;
    readonly codex: ReadonlyArray<string>;
  };
  /**
   * Changes whenever `servers`, `disabledSkills`, `onicodeSkills` or `plugins` do, without exposing a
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
  readonly subagent?: boolean;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  /** cua-driver's MCP server, present when this session may drive the machine's desktop apps. */
  readonly computerMcpServer?: McpStdioServer;
  /** The browser `browser.*` drives in code mode. Server-internal: providers ignore it. */
  readonly browserUse?: { readonly target: AgentBrowserUseTarget; readonly port: number | null };
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  readonly mcpProject?:
    | { readonly id: ProjectId; readonly servers: ReadonlySet<string> }
    | undefined;
}

/**
 * The stdio servers a provider launches for this session, each under the name its tools carry.
 * Turning one on is the user's consent, so providers run their tools without a prompt per call.
 */
export const stdioMcpServers = (
  config: Pick<McpProviderSessionConfig, "computerMcpServer"> | undefined,
): ReadonlyArray<readonly [name: string, server: McpStdioServer]> =>
  config?.computerMcpServer ? [[COMPUTER_MCP_SERVER_NAME, config.computerMcpServer] as const] : [];

/** The names of {@link stdioMcpServers}: where a tool came from Onicode's own driver. */
export const ownMcpServerNames = (
  config: Pick<McpProviderSessionConfig, "computerMcpServer"> | undefined,
): ReadonlyArray<string> => stdioMcpServers(config).map(([name]) => name);
