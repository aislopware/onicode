/**
 * Reads the MCP servers agents load from their own config files, so Settings → Tools can offer
 * to add them to Onicode's list. Read-only: Onicode never writes a provider's config.
 */
import {
  claudeMcpOAuth,
  ProviderDriverKind,
  type AgentMcpServer,
  type AgentMcpServerSource,
  McpServerTransport,
  type ProviderInstanceConfig,
} from "@onicode/contracts";
import { expandHomePath } from "@onicode/provider-core/server/pathExpansion";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

import * as ServerSettingsService from "../serverSettings.ts";
import * as McpServerIcons from "./McpServerIcons.ts";

/** One server as one config file states it. */
export interface FoundMcpServer {
  readonly name: string;
  readonly transport?: McpServerTransport;
  readonly unsupported?: "sse";
  readonly valuesToEnter: ReadonlyArray<string>;
  readonly dropped: ReadonlyArray<string>;
  readonly disabled: boolean;
  /** The folder of the one project the server applies to. */
  readonly project?: string;
  /** A user server's project folders that switch it off. */
  readonly disabledIn?: ReadonlyArray<string>;
}

const decodeTransport = Schema.decodeUnknownOption(McpServerTransport);
// Only a plain reference, alone or after an auth scheme: a fallback (`${TOKEN:-sk-…}`) or other
// text beside it can hold the secret itself.
const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/**
 * A plain reference or "" comes along. A written value is sensitive: the listing leaves it behind for the
 * user to enter again, while the startup import (`keep`) carries it into the secret store.
 */
function variables(
  record: unknown,
  valuesToEnter: Array<string>,
  keep: boolean,
  label = (name: string) => name,
) {
  if (!isRecord(record)) return [];
  return Object.entries(record).flatMap(([name, value]) => {
    if (typeof value !== "string") return [];
    if (value === "" || REFERENCE.test(value)) return [{ name, value, sensitive: false }];
    valuesToEnter.push(label(name));
    return [{ name, value: keep ? value : "", sensitive: true }];
  });
}

function found(
  name: string,
  transport: unknown,
  rest: Omit<FoundMcpServer, "name" | "transport">,
): FoundMcpServer | undefined {
  if (rest.unsupported !== undefined) return { name, ...rest };
  const decoded = decodeTransport(transport);
  return Option.isSome(decoded) ? { name, transport: decoded.value, ...rest } : undefined;
}

// The `mcpServers` shape Claude, Cursor (Grok Build), Kiro, Antigravity and fx share.
const JSON_ENTRY_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "disabled",
  "enabled",
]);

/** What of an HTTP entry's `oauth` Onicode didn't keep, or all of it for any other entry. */
function droppedOAuth(entry: Readonly<Record<string, unknown>>, http: boolean) {
  const oauth = http ? claudeMcpOAuth(entry) : undefined;
  if (oauth === undefined || !isRecord(entry.oauth)) return ["oauth"];
  const kept = (field: string) =>
    field === "clientId" || (field === "callbackPort" && oauth.callbackPort !== undefined);
  return Object.keys(entry.oauth)
    .filter((field) => !kept(field))
    .map((field) => `oauth.${field}`);
}

function jsonEntry(
  name: string,
  entry: unknown,
  keep: boolean,
  project?: string,
): FoundMcpServer | undefined {
  if (!isRecord(entry)) return undefined;
  const valuesToEnter: Array<string> = [];
  const command = stringOf(entry.command);
  const url = stringOf(entry.url) ?? stringOf(entry.serverUrl) ?? stringOf(entry.httpUrl);
  const http = command === undefined && url !== undefined && entry.type !== "sse";
  const oauth = http ? claudeMcpOAuth(entry) : undefined;
  const dropped = Object.keys(entry).flatMap((key) =>
    JSON_ENTRY_KEYS.has(key) ? [] : key === "oauth" ? droppedOAuth(entry, http) : [key],
  );
  // As in a pasted settings.json entry: `enabled` wins over `disabled` when both are set.
  const disabled = "enabled" in entry ? entry.enabled === false : entry.disabled === true;
  const common = {
    valuesToEnter,
    dropped,
    disabled,
    ...(project === undefined ? {} : { project }),
  };
  if (command !== undefined) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg) => typeof arg === "string")
      : [];
    return found(
      name,
      { type: "stdio", command, args, env: variables(entry.env, valuesToEnter, keep) },
      common,
    );
  }
  if (url === undefined) return undefined;
  if (entry.type === "sse") return found(name, undefined, { ...common, unsupported: "sse" });
  // Claude's WebSocket servers aren't HTTP ones, and Onicode has no transport for them.
  if (entry.type === "ws") return undefined;
  const headers = variables(entry.headers, valuesToEnter, keep, (header) => `${header} header`);
  return found(
    name,
    { type: "http", url, headers, ...(oauth === undefined ? {} : { oauth }) },
    common,
  );
}

function jsonServers(
  servers: unknown,
  keep: boolean,
  project?: string,
): ReadonlyArray<FoundMcpServer> {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).flatMap(
    ([name, entry]) => jsonEntry(name, entry, keep, project) ?? [],
  );
}

/** JSONC as the agents read it. The parser recovers from errors, but a broken file is unreadable. */
function parseJsonFile(text: string): unknown {
  const errors: ParseError[] = [];
  const file: unknown = parseJsonc(text, errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  });
  if (errors.length > 0) throw new SyntaxError(`Invalid JSON at offset ${errors[0]!.offset}.`);
  return file;
}

/** A JSON (or JSONC) file with a top-level `mcpServers`. */
function parseMcpServersJson(text: string, keep = false): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonFile(text);
  return isRecord(file) ? jsonServers(file.mcpServers, keep) : [];
}

/** Claude's `.claude.json`: user servers, then each project's own. */
export function parseClaudeJson(text: string, keep = false): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonFile(text);
  if (!isRecord(file)) return [];
  const projects = (isRecord(file.projects) ? Object.entries(file.projects) : []).flatMap(
    ([folder, project]) => (isRecord(project) ? [{ folder, project }] : []),
  );
  // Claude switches a server off in one project by name, in that project's entry.
  const off = (project: Record<string, unknown>) =>
    new Set(
      Array.isArray(project.disabledMcpServers)
        ? project.disabledMcpServers.filter((name) => typeof name === "string")
        : [],
    );
  return [
    ...jsonServers(file.mcpServers, keep).map((server) => {
      const disabledIn = projects
        .filter(({ project }) => off(project).has(server.name))
        .map(({ folder }) => folder);
      return disabledIn.length === 0 ? server : { ...server, disabledIn };
    }),
    ...projects.flatMap(({ folder, project }) =>
      jsonServers(project.mcpServers, keep, folder).map((server) =>
        off(project).has(server.name) ? { ...server, disabled: true } : server,
      ),
    ),
  ];
}

const CODEX_ENTRY_KEYS = new Set([
  "command",
  "args",
  "env",
  "env_vars",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "env_http_headers",
  "enabled",
]);

/** One entry per name, the first winning: a value written out beats one passed through. */
function firstByName<A extends { readonly name: string }>(
  entries: ReadonlyArray<A>,
  key: (name: string) => string = (name) => name,
): ReadonlyArray<A> {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const name = key(entry.name);
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** Codex's `config.toml` `[mcp_servers.<name>]` tables. */
export function parseCodexToml(text: string, keep = false): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseToml(text);
  if (!isRecord(file) || !isRecord(file.mcp_servers)) return [];
  return Object.entries(file.mcp_servers).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const valuesToEnter: Array<string> = [];
    const common = {
      valuesToEnter,
      dropped: Object.keys(entry).filter((key) => !CODEX_ENTRY_KEYS.has(key)),
      disabled: entry.enabled === false,
    };
    // Names Codex passes through from its own environment, skipping unset ones: an empty default
    // keeps Onicode from leaving the whole server out over one.
    const passedThrough = (Array.isArray(entry.env_vars) ? entry.env_vars : []).flatMap((item) => {
      // Codex also takes `{ name, source }`; Onicode starts the server on its own host either way.
      const variable =
        typeof item === "string" ? item : isRecord(item) ? stringOf(item.name) : undefined;
      return variable === undefined ? [] : [{ name: variable, value: `\${${variable}:-}` }];
    });
    const command = stringOf(entry.command);
    if (command !== undefined) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((arg) => typeof arg === "string")
        : [];
      const env = firstByName([...variables(entry.env, valuesToEnter, keep), ...passedThrough]);
      return found(name, { type: "stdio", command, args, env }, common) ?? [];
    }
    const url = stringOf(entry.url);
    if (url === undefined) return [];
    const bearer = stringOf(entry.bearer_token_env_var);
    const headers = firstByName(
      [
        ...variables(entry.http_headers, valuesToEnter, keep, (header) => `${header} header`),
        ...(bearer === undefined ? [] : [{ name: "Authorization", value: `Bearer \${${bearer}}` }]),
        ...(isRecord(entry.env_http_headers)
          ? Object.entries(entry.env_http_headers).flatMap(([header, variable]) =>
              typeof variable === "string" ? [{ name: header, value: `\${${variable}:-}` }] : [],
            )
          : []),
      ],
      (header) => header.toLowerCase(),
    );
    return found(name, { type: "http", url, headers }, common) ?? [];
  });
}

interface ConfigFile {
  readonly agent: string;
  readonly driver: ProviderDriverKind;
  readonly path: string;
  readonly parse: (text: string, keep?: boolean) => ReadonlyArray<FoundMcpServer>;
}

/**
 * The agents' config files, and those of each Claude or Codex instance whose own home is set:
 * its sessions turn their native servers off too, so they would be lost otherwise.
 */
export const configFiles = Effect.fnUntraced(function* (
  instances: Readonly<Record<string, ProviderInstanceConfig>> = {},
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const dir = (variable: string, fallback: string) => {
    const value = env[variable]?.trim();
    return value === undefined || value.length === 0 ? path.join(home, fallback) : value;
  };
  const own = Object.values(instances).flatMap((instance): ReadonlyArray<ConfigFile> => {
    const homePath =
      isRecord(instance.config) && typeof instance.config.homePath === "string"
        ? instance.config.homePath.trim()
        : "";
    if (homePath === "") return [];
    const instanceHome = path.resolve(expandHomePath(homePath, home));
    if (instance.driver === "claudeAgent") {
      return [
        {
          agent: "Claude",
          driver: instance.driver,
          path: path.join(instanceHome, ".claude.json"),
          parse: parseClaudeJson,
        },
      ];
    }
    if (instance.driver === "codex") {
      return [
        {
          agent: "Codex",
          driver: instance.driver,
          path: path.join(instanceHome, "config.toml"),
          parse: parseCodexToml,
        },
      ];
    }
    return [];
  });
  const files: ReadonlyArray<ConfigFile> = [
    {
      agent: "Claude",
      driver: ProviderDriverKind.make("claudeAgent"),
      path: path.join(dir("CLAUDE_CONFIG_DIR", ""), ".claude.json"),
      parse: parseClaudeJson,
    },
    {
      agent: "Codex",
      driver: ProviderDriverKind.make("codex"),
      path: path.join(dir("CODEX_HOME", ".codex"), "config.toml"),
      parse: parseCodexToml,
    },
    {
      agent: "Grok Build",
      driver: ProviderDriverKind.make("cursor"),
      // CURSOR_CONFIG_DIR moves only Cursor's cli-config.json; it loads MCP servers from here.
      path: path.join(home, ".cursor", "mcp.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Kiro",
      driver: ProviderDriverKind.make("kiro"),
      path: path.join(home, ".kiro", "settings", "mcp.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      path: path.join(home, ".gemini", "config", "mcp_config.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      path: path.join(home, ".gemini", "antigravity", "mcp_config.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "fx",
      driver: ProviderDriverKind.make("fx"),
      path: path.join(dir("FX_HOME", ".fx"), "mcp.json"),
      parse: parseMcpServersJson,
    },
    ...own,
  ];
  return [...new Map(files.map((file) => [file.path, file])).values()];
});

/** Two files name the same server when everything Onicode would save matches. */
function sameServerKey({ name, transport, unsupported }: Omit<FoundMcpServer, "disabled">) {
  if (transport === undefined) return [name, unsupported].join("\n");
  const values = transport.type === "stdio" ? transport.env : transport.headers;
  // Length-prefixed, so arguments that join to the same command line stay apart.
  const exact = (text: string) => `${text.length}:${text}`;
  return [
    name,
    transport.type,
    ...(transport.type === "stdio" ? [transport.command, ...transport.args] : [transport.url]),
    ...values.flatMap(({ name: key, value }) => [key, value]),
    ...(transport.type === "http" && transport.oauth !== undefined
      ? [transport.oauth.clientId, String(transport.oauth.callbackPort ?? "")]
      : []),
  ]
    .map(exact)
    .join("");
}

export class AgentMcpServers extends Context.Service<
  AgentMcpServers,
  {
    /**
     * Every server the agents' config files name. The same server in several files is listed
     * once, with each file it came from; a missing or unreadable file names none.
     */
    readonly list: Effect.Effect<{ readonly servers: ReadonlyArray<AgentMcpServer> }>;
  }
>()("onicode/mcp/AgentMcpServers") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);
  const settings = yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
  const list = Effect.fn("AgentMcpServers.list")(function* () {
    const instances = Option.isNone(settings)
      ? {}
      : yield* settings.value.getSettings.pipe(
          Effect.map((current) => current.providerInstances),
          Effect.orElseSucceed(() => ({})),
        );
    return yield* listFrom(fs, icons, instances).pipe(Effect.provideService(Path.Path, path));
  });
  return AgentMcpServers.of({ list: list() });
});

export const layer = Layer.effect(AgentMcpServers, make);

const listFrom = Effect.fn("AgentMcpServers.listFrom")(function* (
  fs: FileSystem.FileSystem,
  icons: Option.Option<McpServerIcons.McpServerIcons["Service"]>,
  instances: Readonly<Record<string, ProviderInstanceConfig>>,
) {
  const home = yield* HostProcess.HomeDirectory;
  const tilde = (file: string) =>
    file === home || file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
  const merged = new Map<
    string,
    {
      server: AgentMcpServer;
      sources: Array<AgentMcpServerSource>;
      dropped: Array<string>;
    }
  >();
  for (const config of yield* configFiles(instances)) {
    const text = yield* fs.readFileString(config.path).pipe(Effect.option);
    if (Option.isNone(text)) continue;
    // A file the agent itself couldn't read either names nothing worth offering.
    const servers = yield* Effect.try({
      try: () => config.parse(text.value),
      catch: () => "unreadable" as const,
    }).pipe(Effect.orElseSucceed(() => []));
    for (const { project, disabled, disabledIn: _disabledIn, ...server } of servers) {
      const source: AgentMcpServerSource = {
        agent: config.agent,
        driver: config.driver,
        file: tilde(config.path),
        ...(project === undefined ? {} : { project: tilde(project) }),
        ...(disabled ? { disabled } : {}),
      };
      const key = sameServerKey(server);
      const existing = merged.get(key);
      if (existing === undefined) {
        const sources = [source];
        const dropped = [...server.dropped];
        merged.set(key, { server: { ...server, sources, dropped }, sources, dropped });
      } else {
        existing.sources.push(source);
        // Every file's settings Onicode leaves out are named, not just the first's.
        for (const setting of server.dropped) {
          if (!existing.dropped.includes(setting)) existing.dropped.push(setting);
        }
      }
    }
  }
  const servers = [...merged.values()].map(({ server }) => server);
  if (Option.isNone(icons)) return { servers };
  return {
    servers: yield* Effect.forEach(
      servers,
      (server) =>
        server.transport?.type !== "http"
          ? Effect.succeed(server)
          : icons.value
              .iconFor(server.transport.url)
              .pipe(Effect.map((icon) => (icon === undefined ? server : { ...server, icon }))),
      { concurrency: 4 },
    ),
  };
});
