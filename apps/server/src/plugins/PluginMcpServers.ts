// oxlint-disable effecttsgo/node-builtin-import -- Effect has no synchronous digest.
import * as NodeCrypto from "node:crypto";

import { claudeMcpOAuth, type McpServerConfig, type McpServerVariable } from "@onicode/contracts";
import type {
  McpProviderSessionTools,
  SessionPlugin,
} from "@onicode/provider-core/server/mcpSession";

import type { PluginMcpEntry } from "./PluginManifest.ts";

const MAX_SERVER_NAME = 48;

/** The MCP servers and copies enabled plugins give sessions. */
export interface PluginToolsSnapshot {
  /** By the name agents see, secrets materialized. */
  readonly servers: Readonly<Record<string, McpServerConfig>>;
  readonly plugins: ReadonlyArray<SessionPlugin>;
  /** Provider installs Onicode delivers itself, which sessions turn off natively. */
  readonly nativePluginsOff: NonNullable<McpProviderSessionTools["nativePluginsOff"]>;
}

export const EMPTY_PLUGIN_TOOLS: PluginToolsSnapshot = {
  servers: {},
  plugins: [],
  nativePluginsOff: { claude: [], codex: [] },
};

const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-") || "x";

/**
 * The name Onicode serves a plugin's server under. It matches Claude's own prefix for plugin
 * tools (`mcp__plugin_<plugin>_<server>__<tool>`), so plugin skills that name tools keep working.
 */
export function pluginMcpServerName(pluginId: string, server: string): string {
  const name = `plugin_${slug(pluginId)}_${slug(server)}`;
  if (name.length <= MAX_SERVER_NAME) return name;
  const digest = NodeCrypto.createHash("sha256").update(name).digest("hex").slice(0, 6);
  return `${name.slice(0, MAX_SERVER_NAME - 7).replace(/[-_]+$/, "")}-${digest}`;
}

export interface PluginVariables {
  readonly root: string;
  readonly data: string;
  /** Values the user gave, materialized. */
  readonly config: Readonly<Record<string, string>>;
  readonly sensitiveKeys: ReadonlySet<string>;
}

const ROOT_VARIABLES = ["CLAUDE_PLUGIN_ROOT", "PLUGIN_ROOT", "CURSOR_PLUGIN_ROOT"];
const DATA_VARIABLES = ["CLAUDE_PLUGIN_DATA", "PLUGIN_DATA"];

/**
 * Expands a plugin's own variables in one value. Other `${NAME}` references stay for the login
 * shell, as in the user's own servers. `missing` collects settings the value needs and lacks.
 */
function expandPluginVariables(
  value: string,
  variables: PluginVariables,
  missing?: Set<string>,
): { readonly value: string; readonly sensitive: boolean } {
  let sensitive = false;
  const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_.]*)\}/g, (whole, name: string) => {
    if (ROOT_VARIABLES.includes(name)) return variables.root;
    if (DATA_VARIABLES.includes(name)) return variables.data;
    if (name.startsWith("user_config.")) {
      const key = name.slice("user_config.".length);
      const configured = Object.hasOwn(variables.config, key) ? variables.config[key] : undefined;
      if (configured === undefined) {
        missing?.add(key);
        return "";
      }
      if (variables.sensitiveKeys.has(key)) sensitive = true;
      return configured;
    }
    return whole;
  });
  return { value: expanded, sensitive };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringRecord = (value: unknown): ReadonlyArray<readonly [string, string]> =>
  isRecord(value)
    ? Object.entries(value).flatMap(([key, entry]) =>
        typeof entry === "string"
          ? [[key, entry] as const]
          : typeof entry === "number" || typeof entry === "boolean"
            ? [[key, String(entry)] as const]
            : [],
      )
    : [];

export interface PluginMcpServer {
  readonly name: string;
  /** The plugin's own name for it. */
  readonly declaredName: string;
  readonly config: McpServerConfig;
  /** Its command line or URL with the plugin's variables left in, never a secret. */
  readonly summary: string;
}

export interface PluginMcpMapping {
  readonly servers: ReadonlyArray<PluginMcpServer>;
  /** Settings a server needs and the user has not given; those servers are left out. */
  readonly missingConfig: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

/** A plugin's declared MCP servers as Onicode-managed servers. */
export function mapPluginMcpServers(
  pluginId: string,
  entries: ReadonlyArray<PluginMcpEntry>,
  variables: PluginVariables,
): PluginMcpMapping {
  const servers: Array<PluginMcpServer> = [];
  const warnings: Array<string> = [];
  const missingAll = new Set<string>();
  for (const { name: declaredName, config } of entries) {
    const missing = new Set<string>();
    const expand = (value: string) => expandPluginVariables(value, variables, missing);
    const variable = (name: string, raw: string): McpServerVariable => {
      const { value, sensitive } = expand(raw);
      return { name, value, sensitive };
    };
    const type = typeof config.type === "string" ? config.type : undefined;
    const url =
      typeof config.url === "string"
        ? config.url
        : typeof config.serverUrl === "string"
          ? config.serverUrl
          : typeof config.httpUrl === "string"
            ? config.httpUrl
            : undefined;
    const name = pluginMcpServerName(pluginId, declaredName);
    if (type === "sse") {
      warnings.push(`MCP server ${declaredName} uses SSE, which Onicode does not serve.`);
      continue;
    }
    if (typeof config.command === "string") {
      if (typeof config.cwd === "string") {
        warnings.push(`MCP server ${declaredName}: its working folder is not kept.`);
      }
      const env = stringRecord(config.env).map(([key, value]) => variable(key, value));
      const declared = new Set(env.map((entry) => entry.name));
      for (const [key, value] of [
        ["PLUGIN_ROOT", variables.root],
        ["CLAUDE_PLUGIN_ROOT", variables.root],
        ["PLUGIN_DATA", variables.data],
        ["CLAUDE_PLUGIN_DATA", variables.data],
      ] as const) {
        if (!declared.has(key)) env.push({ name: key, value, sensitive: false });
      }
      const args = Array.isArray(config.args)
        ? config.args.filter((arg): arg is string => typeof arg === "string")
        : [];
      const command = expand(config.command).value;
      const expandedArgs = args.map((arg) => expand(arg).value);
      for (const key of missing) missingAll.add(key);
      if (missing.size > 0) continue;
      servers.push({
        name,
        declaredName,
        config: {
          enabled: true,
          transport: { type: "stdio", command, args: expandedArgs, env },
        },
        summary: [config.command, ...args].join(" "),
      });
      continue;
    }
    if (url !== undefined) {
      const headers = stringRecord(config.headers).map(([key, value]) => variable(key, value));
      const expandedUrl = expand(url).value;
      for (const key of missing) missingAll.add(key);
      if (missing.size > 0) continue;
      const oauth = claudeMcpOAuth(config);
      servers.push({
        name,
        declaredName,
        config: {
          enabled: true,
          transport: {
            type: "http",
            url: expandedUrl,
            headers,
            ...(oauth === undefined ? {} : { oauth }),
          },
        },
        summary: url,
      });
      continue;
    }
    warnings.push(`MCP server ${declaredName} has neither a command nor a URL.`);
  }
  return { servers, missingConfig: [...missingAll].toSorted(), warnings };
}
