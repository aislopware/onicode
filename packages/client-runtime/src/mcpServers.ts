import {
  isSuggestedMcpServerName,
  McpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpGatewayServer,
  type McpServerConfig,
  type McpServerTransport,
  type McpServerVariable,
  type ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@onicode/contracts";
import { fileDisplayName } from "@onicode/shared/path";
import { secretDestination } from "@onicode/shared/secretDestination";
import { parseUrl } from "@onicode/shared/url";
import * as Schema from "effect/Schema";

/** A project's own servers. An entry without a transport only switches the environment's server. */
export function projectMcpServerConfigs(
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  projectId: ProjectId,
): Readonly<Record<string, McpServerConfig>> {
  return Object.fromEntries(
    Object.entries(settings?.projectSettingsOverrides[projectId]?.mcpServers ?? {}).flatMap(
      ([name, { enabled, transport }]) =>
        transport === undefined ? [] : [[name, { enabled, transport }]],
    ),
  );
}

/** An environment variable or header being edited. */
export interface McpVariableDraft {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  /** The name the environment saved its secret value under; the value isn't sent to clients. */
  readonly savedAs?: string;
}

export interface McpOAuthDraft {
  /** Manual registration: the user's own client. Off, Onicode registers one itself. */
  readonly manual: boolean;
  readonly clientId: string;
  /** Typed here; empty keeps a saved one. */
  readonly clientSecret: string;
  /** The environment holds a secret for this client, which clients never see. */
  readonly secretSaved: boolean;
  readonly issuer: string;
  readonly tokenEndpoint: string;
  /** The port its redirect URI was registered with; empty lets Onicode pick one. */
  readonly callbackPort: string;
}

export interface McpServerDraft {
  readonly name: string;
  readonly kind: "stdio" | "http";
  readonly command: string;
  /** One argument per line, so an argument can hold spaces. */
  readonly args: string;
  /** The saved arguments, kept exactly while the text above is unchanged. */
  readonly savedArgs?: ReadonlyArray<string>;
  readonly url: string;
  readonly variables: ReadonlyArray<McpVariableDraft>;
  /** A client registered with the server's sign-in, for servers that don't register one. */
  readonly oauth: McpOAuthDraft;
  /** Where the saved secrets of the server being edited go; the server drops them at new ones. */
  readonly savedAddresses?: {
    readonly url: string;
    readonly issuer: string | undefined;
    readonly tokenEndpoint: string | undefined;
  };
}

let nextVariableId = 0;
export const newVariableDraft = (): McpVariableDraft => ({
  id: nextVariableId++,
  name: "",
  value: "",
  sensitive: true,
});

function oauthDraftOf(
  oauth: Extract<McpServerTransport, { type: "http" }>["oauth"] | undefined,
): McpOAuthDraft {
  return {
    manual: oauth !== undefined,
    clientId: oauth?.clientId ?? "",
    clientSecret:
      oauth?.clientSecret?.valueRedacted === true ? "" : (oauth?.clientSecret?.value ?? ""),
    secretSaved: oauth?.clientSecret?.valueRedacted === true,
    issuer: oauth?.issuer ?? "",
    tokenEndpoint: oauth?.tokenEndpoint ?? "",
    callbackPort: oauth?.callbackPort === undefined ? "" : String(oauth.callbackPort),
  };
}

export function draftOf(name: string, transport?: McpServerTransport): McpServerDraft {
  const variables = (
    transport === undefined ? [] : transport.type === "stdio" ? transport.env : transport.headers
  ).map((variable) => ({
    id: nextVariableId++,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted === true ? { savedAs: variable.name } : {}),
  }));
  return {
    name,
    kind: transport?.type ?? "stdio",
    command: transport?.type === "stdio" ? transport.command : "",
    args: transport?.type === "stdio" ? transport.args.join("\n") : "",
    ...(transport?.type === "stdio" ? { savedArgs: transport.args } : {}),
    url: transport?.type === "http" ? transport.url : "",
    variables,
    oauth: oauthDraftOf(transport?.type === "http" ? transport.oauth : undefined),
    ...(transport?.type === "http"
      ? {
          savedAddresses: {
            url: transport.url,
            issuer: transport.oauth?.issuer,
            tokenEndpoint: transport.oauth?.tokenEndpoint,
          },
        }
      : {}),
  };
}

const sameDestination = (saved: string | undefined, typed: string) =>
  secretDestination(saved) === secretDestination(typed.trim() || undefined);

/** Saved headers go only to the server's address they were saved for. */
const savedAddressStays = (draft: McpServerDraft) =>
  draft.savedAddresses === undefined || sameDestination(draft.savedAddresses.url, draft.url);

/** A saved secret the user hasn't replaced: the server keeps it when it comes back empty. */
export const keepsSavedValue = (draft: McpServerDraft, variable: McpVariableDraft) =>
  variable.savedAs !== undefined && variable.value.length === 0 && savedAddressStays(draft);

/** A saved client secret also goes only to the issuer and token endpoint it was saved for. */
export const keepsSavedClientSecret = (draft: McpServerDraft) =>
  draft.oauth.secretSaved &&
  draft.oauth.clientSecret.length === 0 &&
  savedAddressStays(draft) &&
  (draft.savedAddresses === undefined ||
    (sameDestination(draft.savedAddresses.issuer, draft.oauth.issuer) &&
      sameDestination(draft.savedAddresses.tokenEndpoint, draft.oauth.tokenEndpoint)));

export type McpServerDraftProblem =
  | { readonly field: "name"; readonly reason: "invalid" | "taken" }
  | { readonly field: "command" | "url"; readonly reason: "missing" | "invalid" }
  | {
      readonly field: "issuer" | "tokenEndpoint" | "clientId" | "callbackPort";
      readonly reason: "invalid" | "missing";
    }
  | {
      readonly field: "variable";
      readonly id: number;
      readonly reason: "name" | "duplicate" | "value";
    };

const isServerName = Schema.is(McpServerName);
const VARIABLE_NAME = /^[^\s=:]+$/;
// The server expands `${NAME}`, `${NAME:-default}` and `${env:NAME}` when a session starts.
function isEnvIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isEnvIdentPart(code: number): boolean {
  return isEnvIdentStart(code) || (code >= 48 && code <= 57);
}

function isPortPrefix(url: string, offset: number): boolean {
  let i = offset - 1;
  while (i >= 0) {
    const code = url.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      i -= 1;
    } else {
      return code === 58;
    }
  }
  return false;
}

function isWebUrl(value: string) {
  const parsed = parseUrl(value);
  return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:");
}

/** Whether `url` is an http(s) URL once expanded. A leading reference can supply the scheme. */
function isHttpUrl(url: string) {
  let nextClose = url.indexOf("}");
  if (nextClose === -1) return isWebUrl(url);
  let cursor = 0;
  const parts: string[] = [];
  while (cursor < url.length) {
    const start = url.indexOf("${", cursor);
    if (start === -1) {
      parts.push(url.slice(cursor));
      break;
    }
    if (nextClose < start + 2) {
      nextClose = url.indexOf("}", start + 2);
      if (nextClose === -1) {
        parts.push(url.slice(cursor));
        break;
      }
    }
    let pos = start + 2;
    if (
      url.startsWith("env:", pos) &&
      pos + 4 < nextClose &&
      isEnvIdentStart(url.charCodeAt(pos + 4))
    ) {
      pos += 4;
    }
    if (pos < nextClose && isEnvIdentStart(url.charCodeAt(pos))) {
      pos += 1;
      while (pos < nextClose && isEnvIdentPart(url.charCodeAt(pos))) {
        pos += 1;
      }
      if (pos === nextClose || (pos + 2 <= nextClose && url.startsWith(":-", pos))) {
        if (start === 0) return true;
        // A port needs digits, but a numeric last host label (`mcp.0`) is parsed as a bad IPv4.
        parts.push(url.slice(cursor, start), isPortPrefix(url, start) ? "0" : "x");
        cursor = nextClose + 1;
        continue;
      }
    }
    parts.push(url.slice(cursor, start + 2));
    cursor = start + 2;
  }
  return isWebUrl(parts.join(""));
}

function callbackPortOf(oauth: McpOAuthDraft) {
  const text = oauth.callbackPort.trim();
  const port = Number(text);
  return /^\d+$/.test(text) && port >= 1 && port <= 65535 ? port : undefined;
}

/** The first thing stopping a save, if any. `taken` holds the other servers' names. */
export function draftProblem(
  draft: McpServerDraft,
  taken: ReadonlySet<string>,
): McpServerDraftProblem | undefined {
  const name = draft.name.trim();
  if (!isServerName(name)) return { field: "name", reason: "invalid" };
  if (taken.has(name)) return { field: "name", reason: "taken" };
  if (draft.kind === "stdio" && draft.command.trim().length === 0) {
    return { field: "command", reason: "missing" };
  }
  if (draft.kind === "http") {
    const url = draft.url.trim();
    if (url.length === 0) return { field: "url", reason: "missing" };
    if (!isHttpUrl(url)) return { field: "url", reason: "invalid" };
    const { oauth } = draft;
    if (oauth.manual) {
      if (oauth.clientId.trim().length === 0) return { field: "clientId", reason: "missing" };
      for (const field of ["issuer", "tokenEndpoint"] as const) {
        const value = oauth[field].trim();
        if (value.length === 0) continue;
        if (!isWebUrl(value)) {
          return { field, reason: "invalid" };
        }
      }
      if (oauth.callbackPort.trim().length > 0 && callbackPortOf(oauth) === undefined) {
        return { field: "callbackPort", reason: "invalid" };
      }
    }
  }
  const seen = new Set<string>();
  for (const variable of draft.variables) {
    const variableName = variable.name.trim();
    if (!VARIABLE_NAME.test(variableName)) {
      return { field: "variable", id: variable.id, reason: "name" };
    }
    const key = draft.kind === "http" ? variableName.toLowerCase() : variableName;
    if (seen.has(key)) return { field: "variable", id: variable.id, reason: "duplicate" };
    seen.add(key);
    if (variable.value.length === 0 && variable.sensitive && !keepsSavedValue(draft, variable)) {
      return { field: "variable", id: variable.id, reason: "value" };
    }
  }
  return undefined;
}

function variableOf(draft: McpServerDraft, variable: McpVariableDraft): McpServerVariable {
  const name = variable.name.trim();
  const { savedAs } = variable;
  if (savedAs === undefined || !keepsSavedValue(draft, variable)) {
    return { name, value: variable.value, sensitive: variable.sensitive };
  }
  return {
    name,
    value: "",
    sensitive: true,
    valueRedacted: true,
    // A renamed variable tells the server where its secret was saved, so the save moves it.
    ...(savedAs === name ? {} : { storedAs: { server: draft.name.trim(), variable: savedAs } }),
  };
}

/** The registered client, or none: Onicode then registers one itself when the server allows it. */
function oauthOf(draft: McpServerDraft): Extract<McpServerTransport, { type: "http" }>["oauth"] {
  const { oauth } = draft;
  const clientId = oauth.clientId.trim();
  if (!oauth.manual || clientId.length === 0) return undefined;
  const clientSecret =
    oauth.clientSecret.length > 0
      ? { value: oauth.clientSecret, sensitive: true }
      : keepsSavedClientSecret(draft)
        ? { value: "", sensitive: true, valueRedacted: true }
        : undefined;
  const callbackPort = callbackPortOf(oauth);
  return {
    clientId,
    ...(callbackPort === undefined ? {} : { callbackPort }),
    ...(oauth.issuer.trim().length === 0 ? {} : { issuer: oauth.issuer.trim() }),
    ...(oauth.tokenEndpoint.trim().length === 0
      ? {}
      : { tokenEndpoint: oauth.tokenEndpoint.trim() }),
    ...(clientSecret === undefined ? {} : { clientSecret }),
  };
}

/** The config to save. `previous` is the server being edited or imported: its switch carries over. */
export function configOf(
  draft: McpServerDraft,
  previous?: Pick<McpServerConfig, "enabled">,
): McpServerConfig {
  const variables = draft.variables.map((variable) => variableOf(draft, variable));
  const transport: McpServerTransport =
    draft.kind === "stdio"
      ? {
          type: "stdio",
          command: draft.command.trim(),
          // Lines can't hold an empty argument or a line break, so untouched ones stay as saved.
          args:
            draft.savedArgs !== undefined && draft.args === draft.savedArgs.join("\n")
              ? draft.savedArgs
              : draft.args.split("\n").filter((arg) => arg.trim().length > 0),
          env: variables,
        }
      : {
          type: "http",
          url: draft.url.trim(),
          headers: variables,
          ...(() => {
            const oauth = oauthOf(draft);
            return oauth === undefined ? {} : { oauth };
          })(),
        };
  return { enabled: previous?.enabled ?? true, transport };
}

/**
 * Whether editing a server's transport invalidates any OAuth grant held for the previous config,
 * requiring sign-out before saving so the old grant isn't stranded in the secret store.
 */
export function mcpServerNeedsSignOut(
  previous: McpServerTransport | undefined,
  next: McpServerTransport,
): boolean {
  if (previous?.type !== "http") return false;
  if (next.type !== "http" || next.url !== previous.url) return true;
  return (
    previous.oauth?.clientId !== next.oauth?.clientId ||
    previous.oauth?.issuer !== next.oauth?.issuer ||
    previous.oauth?.tokenEndpoint !== next.oauth?.tokenEndpoint
  );
}

const MCP_SERVER_GROUPS = ["signed-in", "needs-sign-in", "other"] as const;
export type McpServerGroup = (typeof MCP_SERVER_GROUPS)[number];

export type McpServerNoteKind =
  | "signed-in-turned-off"
  | "signed-in-local"
  | "signed-in-insecure"
  | "labs-off-signed-in"
  | "labs-off-signed-out"
  | "sign-in-dismissed"
  | "code-mode"
  | "unreachable"
  | "headers"
  | "no-sign-in"
  | "local"
  | "insecure"
  | "turned-off";

export type McpServerNoteTone = "ready" | "muted" | "warning" | "error";

export interface McpServerNote {
  readonly kind: McpServerNoteKind;
  readonly tone: McpServerNoteTone;
}

export interface GroupedMcpServers {
  readonly group: McpServerGroup;
  readonly servers: ReadonlyArray<McpGatewayServer>;
}

/** Builds an atomic settings patch to dismiss or restore one MCP server's sign-in prompt. */
export function mcpSignInDismissalPatch(options: {
  readonly server: string;
  readonly dismissed: boolean;
}): Pick<ServerSettingsPatch, "setMcpSignInDismissals"> {
  return {
    setMcpSignInDismissals: [{ server: options.server, dismissed: options.dismissed }],
  };
}

/** Builds an atomic settings patch to turn one agent-configured MCP server off or back on. */
export function agentMcpServerOffPatch(options: {
  readonly server: string;
  readonly off: boolean;
}): Pick<ServerSettingsPatch, "setDisabledAgentMcpServers"> {
  return {
    setDisabledAgentMcpServers: [{ server: options.server, disabled: options.off }],
  };
}

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
export function mcpServerEntry(
  configs: Readonly<Record<string, McpServerConfig>>,
  name: string,
): McpServerConfig | undefined {
  return Object.hasOwn(configs, name) ? configs[name] : undefined;
}

/**
 * The Labs gateway being off is stated once for the section, so rows still group by whether Onicode
 * holds a sign-in or can sign in once the gateway is on.
 */
export function classifyMcpServerGroup(server: McpGatewayServer): McpServerGroup {
  if (server.signIn === "signed-in") return "signed-in";
  const unavailable = server.unavailable === "labs-off" ? undefined : server.unavailable;
  return server.signIn === "signed-out" && unavailable === undefined ? "needs-sign-in" : "other";
}

/**
 * Short row status when the group heading alone doesn't explain the server's state.
 * Active signed-in and needs-sign-in rows return null so the address can use the full width.
 */
export function mcpServerNote(
  server: McpGatewayServer,
  config: McpServerConfig | undefined,
  options?: { readonly signInPromptDismissed?: boolean },
): McpServerNote | null {
  if (server.signIn === "signed-in") {
    switch (server.unavailable) {
      case "turned-off":
        return { kind: "signed-in-turned-off", tone: "warning" };
      case "runs-locally":
        return { kind: "signed-in-local", tone: "warning" };
      case "insecure-address":
        return { kind: "signed-in-insecure", tone: "warning" };
      case "labs-off":
        return { kind: "labs-off-signed-in", tone: "warning" };
      default:
        return server.usedThroughCodeMode ? { kind: "code-mode", tone: "ready" } : null;
    }
  }

  if (server.signIn === "signed-out" && server.unavailable === "labs-off") {
    return { kind: "labs-off-signed-out", tone: "warning" };
  }

  if (classifyMcpServerGroup(server) === "needs-sign-in") {
    if (options?.signInPromptDismissed === true) {
      return { kind: "sign-in-dismissed", tone: "muted" };
    }
    return server.usedThroughCodeMode ? { kind: "code-mode", tone: "ready" } : null;
  }

  switch (server.unavailable) {
    case "turned-off":
      return { kind: "turned-off", tone: "muted" };
    case "runs-locally":
      return { kind: "local", tone: "ready" };
    case "insecure-address":
      return { kind: "insecure", tone: "warning" };
    case "labs-off":
    default:
      if (server.signIn === "unreachable") {
        return { kind: "unreachable", tone: "error" };
      }
      if (server.signIn === "no-sign-in") {
        if (server.usedThroughCodeMode) return { kind: "code-mode", tone: "ready" };
        return config?.transport.type === "http" && config.transport.headers.length > 0
          ? { kind: "headers", tone: "ready" }
          : { kind: "no-sign-in", tone: "ready" };
      }
      return null;
  }
}

function serverSortRank(server: McpGatewayServer): number {
  if (server.signIn === "signed-in") {
    return server.unavailable === undefined || server.unavailable === "labs-off" ? 0 : 1;
  }
  switch (server.unavailable) {
    case "turned-off":
      return 3;
    case "insecure-address":
      return 2;
    case "runs-locally":
      return 1;
    case "labs-off":
    default:
      return server.signIn === "unreachable" ? 0 : 1;
  }
}

export function groupMcpServers(servers: ReadonlyArray<McpGatewayServer>): {
  readonly groups: ReadonlyArray<GroupedMcpServers>;
  readonly showGroupHeaders: boolean;
} {
  const buckets = new Map<McpServerGroup, Array<McpGatewayServer>>();
  for (const server of servers) {
    const group = classifyMcpServerGroup(server);
    const list = buckets.get(group);
    if (list) list.push(server);
    else buckets.set(group, [server]);
  }

  const groups: Array<GroupedMcpServers> = [];
  for (const group of MCP_SERVER_GROUPS) {
    const list = buckets.get(group);
    if (!list || list.length === 0) continue;
    groups.push({
      group,
      servers: [...list].sort(
        (left, right) =>
          serverSortRank(left) - serverSortRank(right) || left.name.localeCompare(right.name),
      ),
    });
  }

  const showGroupHeaders =
    groups.length > 1 || (groups.length === 1 && groups[0]!.group !== "other");
  return { groups, showGroupHeaders };
}

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

// Arguments compare one by one: `["a b"]` and `["a", "b"]` show the same command line.
function sameAddress(found: McpServerTransport, saved: McpServerTransport): boolean {
  if (found.type === "http" || saved.type === "http") {
    return found.type === "http" && saved.type === "http" && found.url === saved.url;
  }
  return (
    found.command === saved.command &&
    found.args.length === saved.args.length &&
    found.args.every((arg, index) => arg === saved.args[index])
  );
}

// Variables or headers match by name, and `${NAME}` references by value too; a written value
// is re-entered on import, so it can't be compared.
function sameVariables(found: McpServerTransport, saved: McpServerTransport): boolean {
  const ours = variablesOf(saved);
  const theirs = variablesOf(found);
  return (
    ours.length === theirs.length &&
    theirs.every((variable) =>
      ours.some(
        (own) => own.name === variable.name && (variable.sensitive || own.value === variable.value),
      ),
    )
  );
}

// When the agent's config specifies an OAuth client (clientId / callbackPort), Onicode's copy
// matches only when it has that client too; extra Onicode-only fields (clientSecret, issuer) stay.
function sameOAuth(found: McpServerTransport, saved: McpServerTransport): boolean {
  if (found.type !== "http" || saved.type !== "http") return true;
  if (found.oauth === undefined) return true;
  return (
    saved.oauth?.clientId === found.oauth.clientId &&
    saved.oauth?.callbackPort === found.oauth.callbackPort
  );
}

/**
 * Added when Onicode has the server at the same address, variables and OAuth client under the
 * agent's name, or the `-<n>` name an import picks when that one is taken; a different server
 * sharing the name is still offered.
 */
export function isAgentMcpServerInOnicode(
  server: AgentMcpServer,
  configs: Readonly<Record<string, McpServerConfig>>,
): boolean {
  const transport = server.transport;
  if (transport === undefined) return false;
  return Object.entries(configs).some(
    ([name, config]) =>
      isSuggestedMcpServerName(server.name, name) &&
      sameAddress(transport, config.transport) &&
      sameVariables(transport, config.transport) &&
      sameOAuth(transport, config.transport),
  );
}

export function sortAgentMcpServers(
  servers: ReadonlyArray<AgentMcpServer>,
  configs: Readonly<Record<string, McpServerConfig>>,
): ReadonlyArray<AgentMcpServer> {
  const rank = (server: AgentMcpServer) => {
    if (server.transport === undefined) return 2;
    return isAgentMcpServerInOnicode(server, configs) ? 1 : 0;
  };
  return [...servers].sort(
    (left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name),
  );
}

/** Short label for the From column, using project folder names instead of full paths. */
export function formatAgentSourcesCompact(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const labels: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const label =
      source.project === undefined
        ? source.agent
        : `${source.agent} · ${fileDisplayName(source.project)}`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join(", ");
}

/** Full origin details for hover/focus tooltips, including full project folders and config files. */
export function formatAgentSourcesDetail(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const lines: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const line =
      source.project === undefined
        ? `${source.agent} (${source.file})`
        : `${source.agent} · ${source.project} (${source.file})`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join("\n");
}
