import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  ForwardCompatibleArray,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { SecretReference } from "./secretReference.ts";

/**
 * MCP servers and skill switches that Onicode applies to every provider session.
 *
 * A server here is injected into each session next to the built-in `onicode`
 * server; Onicode never writes a provider's own config files. Servers a provider
 * already loads from its own config keep working untouched.
 */

/**
 * Lowercase letters, digits, `-` and `_`, starting with a letter, which every provider accepts
 * as a server key and tool prefix. No `__` or trailing `_`: Claude names tools
 * `mcp__<server>__<tool>`, so `onicode__x` would be routed to, and pre-approved as, Onicode's own.
 */
const MCP_SERVER_NAME_PATTERN = /^[a-z][a-z0-9-]*(?:_[a-z0-9-]+)*$/;
const MCP_SERVER_NAME_MAX_CHARS = 48;
/** Onicode's own server, which every session already gets. */
const ONICODE_MCP_SERVER_NAME = "onicode";
/** Reserved for Onicode's own servers; tool presentation reads `onicode-direct` as Onicode's. */
const RESERVED_MCP_SERVER_NAMES: ReadonlySet<string> = new Set([
  ONICODE_MCP_SERVER_NAME,
  "onicode-direct",
]);

export const McpServerName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MCP_SERVER_NAME_MAX_CHARS),
  Schema.isPattern(MCP_SERVER_NAME_PATTERN),
  Schema.makeFilter((name: string) =>
    RESERVED_MCP_SERVER_NAMES.has(name) ? `"${name}" is reserved for Onicode.` : true,
  ),
);
export type McpServerName = typeof McpServerName.Type;

/**
 * An environment variable or HTTP header. A `sensitive` value moves to the secret store;
 * clients see it empty with `valueRedacted`, and sending that back keeps it. After a rename
 * the client sends `storedAs`, the names it was saved under, so the save moves the secret.
 */
export const McpServerVariable = Schema.Struct({
  name: TrimmedNonEmptyString,
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
  /** Companion secret reference beside empty value so older clients still decode safely. */
  secret: Schema.optionalKey(SecretReference),
  storedAs: Schema.optionalKey(
    Schema.Struct({ server: TrimmedNonEmptyString, variable: TrimmedNonEmptyString }),
  ),
});
export type McpServerVariable = typeof McpServerVariable.Type;

export const McpStdioTransport = Schema.Struct({
  type: Schema.Literal("stdio"),
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  env: Schema.Array(McpServerVariable).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type McpStdioTransport = typeof McpStdioTransport.Type;

/**
 * A client the user registered with the server's OAuth provider, for servers such as Google's
 * that don't let a client register itself. Its secret is kept like a variable's value.
 */
export const McpServerOAuth = Schema.Struct({
  clientId: TrimmedNonEmptyString,
  /**
   * The authorization server this client belongs to. Without it, a client with a secret signs in
   * only at the MCP server's own origin, so a discovery document can't send the secret elsewhere.
   */
  issuer: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * The token endpoint, when it isn't on the issuer's origin. A client secret set here goes only
   * to the issuer's origin or to this exact address.
   */
  tokenEndpoint: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * The loopback port the client's redirect URI was registered with, for providers such as Slack
   * that match it exactly. Without it, Onicode picks a port and the provider must accept any.
   */
  callbackPort: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  ),
  clientSecret: Schema.optionalKey(
    Schema.Struct({
      value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
      sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
      valueRedacted: Schema.optionalKey(Schema.Boolean),
      secret: Schema.optionalKey(SecretReference),
      /** The server it was saved under, after a rename. */
      storedAs: Schema.optionalKey(Schema.Struct({ server: TrimmedNonEmptyString })),
    }),
  ),
});
export type McpServerOAuth = typeof McpServerOAuth.Type;

export const McpHttpTransport = Schema.Struct({
  type: Schema.Literal("http"),
  url: TrimmedNonEmptyString,
  headers: Schema.Array(McpServerVariable).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  oauth: Schema.optionalKey(McpServerOAuth),
});
export type McpHttpTransport = typeof McpHttpTransport.Type;

export const McpServerTransport = Schema.Union([McpStdioTransport, McpHttpTransport]);
export type McpServerTransport = typeof McpServerTransport.Type;

export const McpServerConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  transport: McpServerTransport,
});
export type McpServerConfig = typeof McpServerConfig.Type;

/** The `.mcp.json` entry a project's server was copied from when the user trusted it. */
export const McpServerRepositoryPin = Schema.Struct({
  name: TrimmedNonEmptyString,
  sha256: TrimmedNonEmptyString,
});
export type McpServerRepositoryPin = typeof McpServerRepositoryPin.Type;

/**
 * One server in a project's overrides. With a transport it adds a server to
 * the project, or replaces the environment's server of the same name. Without
 * one it only switches the inherited server on or off for the project.
 */
export const McpServerProjectOverride = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  transport: Schema.optionalKey(McpServerTransport),
  /** Trusted from the repository's `.mcp.json`: the file's name for it and the entry's hash then. */
  repository: Schema.optionalKey(McpServerRepositoryPin),
});
export type McpServerProjectOverride = typeof McpServerProjectOverride.Type;

const readableMcpServerName = Schema.decodeUnknownOption(McpServerName);

/** Servers by name. An entry that doesn't decode is dropped, so one bad entry leaves the rest working. */
const lenientMcpServerRecord = <Value extends Schema.Top>(value: Value) => {
  const record = Schema.Record(McpServerName, value);
  const readableValue = Schema.decodeUnknownOption(value as never);
  return Schema.Record(Schema.String, Schema.Unknown).pipe(
    Schema.decodeTo(
      record,
      SchemaTransformation.transform<
        (typeof record)["Encoded"],
        { readonly [name: string]: unknown }
      >({
        decode: (raw) =>
          Object.fromEntries(
            Object.entries(raw).filter(
              ([name, entry]) =>
                Option.isSome(readableMcpServerName(name)) && Option.isSome(readableValue(entry)),
            ),
          ) as (typeof record)["Encoded"],
        encode: (servers) => servers,
      }),
    ),
  );
};

export const McpServers = lenientMcpServerRecord(McpServerConfig);
export type McpServers = typeof McpServers.Type;

export const McpServerProjectOverrides = lenientMcpServerRecord(McpServerProjectOverride);
export type McpServerProjectOverrides = typeof McpServerProjectOverrides.Type;

/**
 * Skills switched off on the environment, by the name agents invoke them
 * with. A name rather than a path: the same skill is reached through several
 * folders (symlinked into each provider's directory, or a worktree's copy of
 * the repo), and a provider only ever sees one of them.
 */
export const DisabledSkills = ForwardCompatibleArray(TrimmedNonEmptyString);
export type DisabledSkills = typeof DisabledSkills.Type;

/**
 * A project's per-skill switches, keyed by skill name. `true` turns a skill
 * off for the project; `false` turns one the environment disabled back on.
 * An absent name inherits.
 */
export const DisabledSkillsProjectOverride = Schema.Record(TrimmedNonEmptyString, Schema.Boolean);
export type DisabledSkillsProjectOverride = typeof DisabledSkillsProjectOverride.Type;

/**
 * A thread's own switches, by name. `true` turns a server or skill on for the
 * thread even where settings have it off; `false` turns it off. An absent
 * name follows settings, and a name this environment doesn't define is
 * skipped: a thread switches servers, it never defines one.
 */
export const ThreadToolOverrides = Schema.Struct({
  mcpServers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, Schema.Boolean)),
  skills: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, Schema.Boolean)),
});
export type ThreadToolOverrides = typeof ThreadToolOverrides.Type;

/** An MCP server as a provider session receives it: secrets materialized, enabled only. */
export interface ResolvedMcpServer {
  readonly name: McpServerName;
  readonly transport: McpServerTransport;
}

/** Variables as a provider needs them; a redacted value that never materialized is dropped. */
export function mcpServerVariableRecord(
  variables: ReadonlyArray<McpServerVariable>,
): Record<string, string> {
  const record: Record<string, string> = {};
  for (const variable of variables) {
    if (variable.valueRedacted === true && variable.value.length === 0) continue;
    record[variable.name] = variable.value;
  }
  return record;
}

/**
 * The client a Claude Code `.mcp.json` entry registered with its server's sign-in (`oauth.clientId`
 * and `callbackPort`); undefined without one. Its secret lives in Claude Code's keychain, not here.
 */
export function claudeMcpOAuth(
  entry: Readonly<Record<string, unknown>>,
): McpServerOAuth | undefined {
  const oauth = entry.oauth;
  if (typeof oauth !== "object" || oauth === null) return undefined;
  const { clientId, callbackPort } = oauth as Readonly<Record<string, unknown>>;
  if (typeof clientId !== "string" || clientId.trim().length === 0) return undefined;
  return {
    clientId: clientId.trim(),
    ...(typeof callbackPort === "number" &&
    Number.isInteger(callbackPort) &&
    callbackPort >= 1 &&
    callbackPort <= 65535
      ? { callbackPort }
      : {}),
  };
}

/** What a row shows for a server: its command line or URL, never a secret. */
export function mcpServerTransportSummary(transport: McpServerTransport): string {
  return transport.type === "stdio"
    ? [transport.command, ...transport.args].join(" ")
    : transport.url;
}

// ── Listing ──────────────────────────────────────────────────────────

export const AgentToolsListInput = Schema.Struct({
  /** Report what this thread's sessions get, its overrides included. */
  threadId: Schema.optional(ThreadId),
  /** Without a thread: what a new thread in this project gets. */
  projectId: Schema.optional(ProjectId),
});
export type AgentToolsListInput = typeof AgentToolsListInput.Type;

export const AgentToolsMcpServer = Schema.Struct({
  // Not McpServerName: an older environment can list a name today's rules reject.
  name: TrimmedNonEmptyString,
  /** Its command line or URL, never a secret. */
  summary: Schema.String,
  definedBy: Schema.Literals(["settings", "project"]),
  /** On before the thread's overrides apply. */
  settingsEnabled: Schema.Boolean,
  /** On for the thread's sessions. */
  enabled: Schema.Boolean,
  /** Left out of sessions while these environment variables aren't set. */
  missingVariables: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Never set: Onicode's own servers no longer mask a user's server. Kept for released clients. */
  replacedByOnicode: Schema.optionalKey(Schema.Boolean),
  /** Trusted from the repository; it runs a file in the workspace, so only Full access threads start it. */
  fullAccessOnly: Schema.optionalKey(Schema.Literal(true)),
  /** The installed plugin that brings it; `definedBy` stays "settings" for older clients. */
  plugin: Schema.optionalKey(Schema.String),
});
export type AgentToolsMcpServer = typeof AgentToolsMcpServer.Type;

export const AgentToolsSkill = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** The provider instances whose agents can load it. */
  providers: Schema.Array(ProviderInstanceId),
  settingsEnabled: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type AgentToolsSkill = typeof AgentToolsSkill.Type;

export const AgentToolsList = Schema.Struct({
  mcpServers: Schema.Array(AgentToolsMcpServer),
  skills: Schema.Array(AgentToolsSkill),
});
export type AgentToolsList = typeof AgentToolsList.Type;

export class AgentToolsListError extends Schema.TaggedError<AgentToolsListError>()(
  "AgentToolsListError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

// ── Servers a repository suggests ───────────────────────────────────

export const RepositoryMcpServersInput = Schema.Struct({ projectId: ProjectId });
export type RepositoryMcpServersInput = typeof RepositoryMcpServersInput.Type;

/**
 * A server the project's `.mcp.json` names. Never started until the user trusts it, which copies the
 * entry into the project's servers with its hash; a later edit to the file asks for review.
 */
export const RepositoryMcpServer = Schema.Struct({
  /** The file's name for it. */
  name: Schema.String,
  /** The name Onicode keeps it under once trusted. */
  savedAs: Schema.String,
  /** Its command line or URL as the file has it now. */
  summary: Schema.String,
  /** Environment variables or headers the entry sets, by name only. */
  variables: Schema.Array(Schema.String),
  /** SHA-256 of the entry as the file has it now; trusting sends it back. */
  sha256: Schema.String,
  /** `changed`: trusted, but the file's entry differs from the copy Onicode runs. */
  state: Schema.Literals(["suggested", "trusted", "changed"]),
  /** The trusted copy's command line or URL, when the file changed since. */
  trustedSummary: Schema.optionalKey(Schema.String),
  /** It runs a file in the workspace, which its hash does not cover: only Full access threads start it. */
  runsWorkspaceFile: Schema.Boolean,
  /** Trusting it replaces the environment's or the project's own server of that name in this project. */
  replaces: Schema.optionalKey(Schema.Literals(["environment", "project"])),
  /** Onicode can't run it: `sse` predates the HTTP transport, `invalid` doesn't parse. */
  unsupported: Schema.optionalKey(Schema.Literals(["sse", "invalid"])),
});
export type RepositoryMcpServer = typeof RepositoryMcpServer.Type;

export const RepositoryMcpServers = Schema.Struct({
  /** False when the project has no `.mcp.json`. */
  found: Schema.Boolean,
  servers: Schema.Array(RepositoryMcpServer),
});
export type RepositoryMcpServers = typeof RepositoryMcpServers.Type;

export const RepositoryMcpServerTrustInput = Schema.Struct({
  projectId: ProjectId,
  /** The file's name for the server. */
  name: TrimmedNonEmptyString,
  /** The hash the user reviewed; `null` untrusts it. */
  sha256: Schema.NullOr(TrimmedNonEmptyString),
});
export type RepositoryMcpServerTrustInput = typeof RepositoryMcpServerTrustInput.Type;

export class RepositoryMcpServerError extends Schema.TaggedError<RepositoryMcpServerError>()(
  "RepositoryMcpServerError",
  {
    message: TrimmedNonEmptyString,
    /** The file changed since it was listed; list it again and review. */
    changed: Schema.optional(Schema.Boolean),
  },
) {}

// ── Servers agents configure themselves ─────────────────────────────

/** Where an agent's own config names a server. */
export const AgentMcpServerSource = Schema.Struct({
  /** The agent, as the user knows it: "Claude", "Codex", "Grok Build". */
  agent: Schema.String,
  /** The provider driver that runs that agent, for its icon. */
  driver: ProviderDriverKind,
  /** The config file, with the home folder written as `~`. */
  file: Schema.String,
  /** The folder of the one project the agent loads it in. */
  project: Schema.optionalKey(Schema.String),
  /** Switched off in that agent's config. */
  disabled: Schema.optionalKey(Schema.Boolean),
});
export type AgentMcpServerSource = typeof AgentMcpServerSource.Type;

/**
 * A server an agent loads from its own config, as Onicode would save it. Written environment and
 * header values stay behind: they are left empty and sensitive for the user to enter, while
 * `${NAME}` references come along as they are.
 */
export const AgentMcpServer = Schema.Struct({
  /** The agent's name for it, which Onicode may not accept as is. */
  name: Schema.String,
  /** Absent when Onicode can't run it: `sse` servers predate the HTTP transport Onicode speaks. */
  transport: Schema.optionalKey(McpServerTransport),
  unsupported: Schema.optionalKey(Schema.Literal("sse")),
  /** Variables and headers whose written values the user enters again. */
  valuesToEnter: Schema.Array(Schema.String),
  /** Settings Onicode keeps no place for, such as a working folder or timeouts. */
  dropped: Schema.Array(Schema.String),
  sources: Schema.Array(AgentMcpServerSource),
  /** Its icon as a small data URL: the one it advertises, else its site's favicon. */
  icon: Schema.optionalKey(Schema.String),
});
export type AgentMcpServer = typeof AgentMcpServer.Type;

export const AgentMcpServers = Schema.Struct({ servers: Schema.Array(AgentMcpServer) });
export type AgentMcpServers = typeof AgentMcpServers.Type;

// The pattern allows single underscores between parts only.
const trimServerNameEnd = (text: string) => {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "-" || text[end - 1] === "_")) end -= 1;
  return end === text.length ? text : text.slice(0, end);
};

const mcpServerNameBase = (name: string) =>
  trimServerNameEnd(
    trimServerNameEnd(
      name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/_+/g, "_")
        .replace(/^[^a-z]+/, ""),
    ).slice(0, MCP_SERVER_NAME_MAX_CHARS),
  ) || "server";

const numberedMcpServerName = (base: string, suffix: number) =>
  `${base.slice(0, MCP_SERVER_NAME_MAX_CHARS - String(suffix).length - 1)}-${suffix}`;

/** A name Onicode accepts for a server an agent named `name`, unused among `taken`. */
export function suggestMcpServerName(name: string, taken: ReadonlySet<string>): string {
  const base = mcpServerNameBase(name);
  const free = (candidate: string) =>
    !taken.has(candidate) && !RESERVED_MCP_SERVER_NAMES.has(candidate);
  if (free(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = numberedMcpServerName(base, suffix);
    if (free(candidate)) return candidate;
  }
}

/** Whether `suggestMcpServerName` can pick `candidate` for a server an agent named `name`. */
export function isSuggestedMcpServerName(name: string, candidate: string): boolean {
  if (RESERVED_MCP_SERVER_NAMES.has(candidate)) return false;
  const base = mcpServerNameBase(name);
  const suffix = Number(/-(\d+)$/.exec(candidate)?.[1]);
  return candidate === base || (suffix >= 2 && candidate === numberedMcpServerName(base, suffix));
}
