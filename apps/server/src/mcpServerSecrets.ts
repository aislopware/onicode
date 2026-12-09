/**
 * Sensitive MCP server variables live in the secret store, never in settings.json or on
 * the wire, as `{value: "", valueRedacted: true}`; sending that back keeps the secret.
 * Variables may alternatively point at a secret provider via `secret: SecretReference`.
 * Servers sit in the environment's `mcpServers` and each project's entry; helpers walk both.
 */
import type {
  McpServerConfig,
  McpServerOAuth,
  McpServerProjectOverride,
  McpServerVariable,
  ProjectSettingsOverrides,
  SecretReference,
  ServerSettings,
} from "@onicode/contracts";
import type * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import { secretDestination } from "@onicode/shared/secretDestination";
import * as Effect from "effect/Effect";

/** Where a server lives: the environment, or one project's overrides. */
type McpServerOwner = { readonly kind: "environment" } | { readonly kind: "project"; id: string };

type ServerEntry = McpServerConfig | McpServerProjectOverride;

const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

/** Deterministic per (owner, server, variable kind, variable name). */
function mcpServerSecretName(input: {
  readonly owner: McpServerOwner;
  readonly server: string;
  readonly variableKind: VariableKind;
  readonly variable: string;
}): string {
  const owner = input.owner.kind === "environment" ? "env" : `project-${encode(input.owner.id)}`;
  return `mcp-${owner}-${encode(input.server)}-${input.variableKind}-${encode(input.variable)}`;
}

type VariableKind = "env" | "header" | "oauth";

interface VariableSite {
  readonly owner: McpServerOwner;
  readonly server: string;
  readonly variableKind: VariableKind;
  readonly variable: McpServerVariable;
  /** The addresses that decide where the value goes; a kept secret needs the same ones. */
  readonly sentTo: ReadonlyArray<string | undefined>;
}

type OAuthClientSecret = NonNullable<McpServerOAuth["clientSecret"]>;

/** As a variable, an OAuth client secret shares a header's handling. */
const oauthSecretVariable = (secret: OAuthClientSecret): McpServerVariable => ({
  name: "clientSecret",
  value: secret.value,
  sensitive: secret.sensitive,
  ...(secret.valueRedacted === undefined ? {} : { valueRedacted: secret.valueRedacted }),
  ...(secret.secret === undefined ? {} : { secret: secret.secret }),
  ...(secret.storedAs === undefined
    ? {}
    : { storedAs: { server: secret.storedAs.server, variable: "clientSecret" } }),
});

const oauthSecretOf = (variable: McpServerVariable): OAuthClientSecret => ({
  value: variable.value,
  sensitive: variable.sensitive,
  ...(variable.valueRedacted === undefined ? {} : { valueRedacted: variable.valueRedacted }),
  ...(variable.secret === undefined ? {} : { secret: variable.secret }),
  ...(variable.storedAs === undefined ? {} : { storedAs: { server: variable.storedAs.server } }),
});

const sameSecretReference = (left: SecretReference, right: SecretReference) =>
  left.provider === right.provider && left.reference === right.reference;

/** A header goes to the server; a client secret to the token endpoint its sign-in finds or pins. */
const sentTo = (entry: ServerEntry, kind: VariableKind): ReadonlyArray<string | undefined> => {
  const transport = entry.transport;
  if (transport?.type !== "http") return [];
  return kind === "oauth"
    ? [transport.url, transport.oauth?.issuer, transport.oauth?.tokenEndpoint]
    : [transport.url];
};

function variablesOf(
  entry: ServerEntry,
): ReadonlyArray<{ readonly kind: VariableKind; readonly variable: McpServerVariable }> {
  const transport = entry.transport;
  if (transport === undefined) return [];
  if (transport.type === "stdio") {
    return transport.env.map((variable) => ({ kind: "env", variable }));
  }
  const secret = transport.oauth?.clientSecret;
  return [
    ...transport.headers.map((variable) => ({ kind: "header" as const, variable })),
    ...(secret === undefined
      ? []
      : [{ kind: "oauth" as const, variable: oauthSecretVariable(secret) }]),
  ];
}

function* variableSites(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
): Generator<VariableSite> {
  for (const [server, entry] of Object.entries(settings.mcpServers)) {
    for (const { kind, variable } of variablesOf(entry)) {
      yield {
        owner: { kind: "environment" },
        server,
        variableKind: kind,
        variable,
        sentTo: sentTo(entry, kind),
      };
    }
  }
  for (const [id, overrides] of Object.entries(settings.projectSettingsOverrides)) {
    for (const [server, entry] of Object.entries(overrides.mcpServers ?? {})) {
      for (const { kind, variable } of variablesOf(entry)) {
        yield {
          owner: { kind: "project", id },
          server,
          variableKind: kind,
          variable,
          sentTo: sentTo(entry, kind),
        };
      }
    }
  }
}

const siteSecretName = (site: VariableSite) =>
  mcpServerSecretName({
    owner: site.owner,
    server: site.server,
    variableKind: site.variableKind,
    variable: site.variable.name,
  });

const previousSiteNameFor = (site: VariableSite) =>
  site.variable.storedAs === undefined
    ? siteSecretName(site)
    : siteSecretName({
        ...site,
        server: site.variable.storedAs.server,
        variable: { ...site.variable, name: site.variable.storedAs.variable },
      });

/**
 * Rebuild every server in `settings` with `map` applied to each variable.
 * Returns the input unchanged when no server has variables.
 */
function mapVariables(
  settings: ServerSettings,
  map: (site: VariableSite) => McpServerVariable,
): ServerSettings {
  const mapEntry = <Entry extends ServerEntry>(
    owner: McpServerOwner,
    server: string,
    entry: Entry,
  ): Entry => {
    const transport = entry.transport;
    if (transport === undefined) return entry;
    if (transport.type === "stdio") {
      if (transport.env.length === 0) return entry;
      return {
        ...entry,
        transport: {
          ...transport,
          env: transport.env.map((variable) =>
            map({ owner, server, variableKind: "env", variable, sentTo: [] }),
          ),
        },
      };
    }
    const secret = transport.oauth?.clientSecret;
    if (transport.headers.length === 0 && secret === undefined) return entry;
    return {
      ...entry,
      transport: {
        ...transport,
        headers: transport.headers.map((variable) =>
          map({
            owner,
            server,
            variableKind: "header",
            variable,
            sentTo: sentTo(entry, "header"),
          }),
        ),
        ...(transport.oauth === undefined || secret === undefined
          ? {}
          : {
              oauth: {
                ...transport.oauth,
                clientSecret: oauthSecretOf(
                  map({
                    owner,
                    server,
                    variableKind: "oauth",
                    variable: oauthSecretVariable(secret),
                    sentTo: sentTo(entry, "oauth"),
                  }),
                ),
              },
            }),
      },
    };
  };
  const mcpServers = Object.fromEntries(
    Object.entries(settings.mcpServers).map(([server, entry]) => [
      server,
      mapEntry({ kind: "environment" }, server, entry),
    ]),
  ) as ServerSettings["mcpServers"];
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(settings.projectSettingsOverrides).map(([id, overrides]) => [
      id,
      overrides.mcpServers === undefined
        ? overrides
        : ({
            ...overrides,
            mcpServers: Object.fromEntries(
              Object.entries(overrides.mcpServers).map(([server, entry]) => [
                server,
                mapEntry({ kind: "project", id }, server, entry),
              ]),
            ),
          } satisfies ProjectSettingsOverrides),
    ]),
  ) as ServerSettings["projectSettingsOverrides"];
  return { ...settings, mcpServers, projectSettingsOverrides };
}

export interface RedactMcpServerSecretsOptions {
  /** Clients lacking `MCP_SECRET_REFERENCES_CAPABILITY` receive `{ value: "", valueRedacted: true }`. */
  readonly secretReferences?: boolean;
}

/** What a client sees: sensitive values blanked, and references hidden from older clients. */
export function redactMcpServerSecrets(
  settings: ServerSettings,
  options?: RedactMcpServerSecretsOptions,
): ServerSettings {
  const allowReferences = options?.secretReferences === true;
  return mapVariables(settings, ({ variable }) => {
    if (variable.secret !== undefined) {
      const { valueRedacted: _omitRedacted, storedAs: _omitStored, secret, ...rest } = variable;
      return allowReferences
        ? { ...rest, value: "", sensitive: true, secret }
        : { ...rest, value: "", sensitive: true, valueRedacted: true };
    }
    if (!variable.sensitive) {
      const { valueRedacted: _omit, ...rest } = variable;
      return rest;
    }
    return {
      ...variable,
      value: "",
      ...(variable.value.length > 0 || variable.valueRedacted ? { valueRedacted: true } : {}),
    };
  });
}

/** Restores MCP `SecretReference`s echoed back as `{ value: "", valueRedacted: true }` by older clients. */
export function withEchoedMcpSecretReferences(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  const references = new Map<string, SecretReference>();
  for (const site of variableSites(current)) {
    if (site.variable.secret !== undefined) {
      references.set(siteSecretName(site), site.variable.secret);
    }
  }
  if (references.size === 0) return next;
  return mapVariables(next, (site) => {
    if (
      site.variable.secret !== undefined ||
      !site.variable.sensitive ||
      site.variable.value.length > 0 ||
      site.variable.valueRedacted !== true
    ) {
      return site.variable;
    }
    const saved = references.get(previousSiteNameFor(site));
    if (saved === undefined) return site.variable;
    const { valueRedacted: _omit, ...rest } = site.variable;
    return { ...rest, value: "", sensitive: true, secret: saved };
  });
}

/** Clears kept MCP secrets and `SecretReference`s whose destination addresses (`sentTo`) changed. */
export function withoutRedirectedMcpSecrets(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  const previous = new Map<string, VariableSite>();
  for (const site of variableSites(current)) {
    previous.set(siteSecretName(site), site);
  }
  if (previous.size === 0) return next;
  return mapVariables(next, (site) => {
    const previousSite = previous.get(previousSiteNameFor(site));
    if (previousSite === undefined || sameAddresses(previousSite.sentTo, site.sentTo)) {
      return site.variable;
    }
    if (
      site.variable.secret !== undefined &&
      previousSite.variable.secret !== undefined &&
      sameSecretReference(site.variable.secret, previousSite.variable.secret)
    ) {
      const {
        secret: _secret,
        valueRedacted: _redacted,
        storedAs: _stored,
        ...plain
      } = site.variable;
      return { ...plain, value: "" };
    }
    if (
      site.variable.secret === undefined &&
      site.variable.sensitive &&
      site.variable.value.length === 0 &&
      site.variable.valueRedacted === true
    ) {
      const { valueRedacted: _redacted, storedAs: _stored, ...plain } = site.variable;
      return { ...plain, value: "" };
    }
    return site.variable;
  });
}

/** Clears MCP `SecretReference`s pointing at secret providers removed from settings. */
export function withoutRemovedMcpSecretProviderReferences(
  settings: ServerSettings,
  removedProviders: ReadonlySet<string>,
): ServerSettings {
  if (removedProviders.size === 0) return settings;
  return mapVariables(settings, ({ variable }) => {
    if (variable.secret === undefined || !removedProviders.has(variable.secret.provider)) {
      return variable;
    }
    const { secret: _secret, valueRedacted: _redacted, storedAs: _stored, ...plain } = variable;
    return { ...plain, value: "" };
  });
}

/**
 * Keeps the receiver's local secrets when a synced MCP server arrives with empty
 * `{ value: "", sensitive: true }` slots and unchanged destination addresses (`sentTo`).
 */
export function preserveLocalMcpSecretsOnSync(
  current: ServerSettings,
  synced: ServerSettings,
): ServerSettings {
  const localSecrets = new Map<string, VariableSite>();
  for (const site of variableSites(current)) {
    if (
      site.variable.sensitive &&
      site.variable.secret === undefined &&
      holdsValue(site.variable)
    ) {
      localSecrets.set(siteSecretName(site), site);
    }
  }
  if (localSecrets.size === 0) return synced;
  return mapVariables(synced, (site) => {
    if (
      !site.variable.sensitive ||
      site.variable.secret !== undefined ||
      site.variable.value.length > 0 ||
      site.variable.valueRedacted === true
    ) {
      return site.variable;
    }
    const previousSite = localSecrets.get(siteSecretName(site));
    if (previousSite === undefined || !sameAddresses(previousSite.sentTo, site.sentTo)) {
      return site.variable;
    }
    return { ...site.variable, value: "", sensitive: true, valueRedacted: true };
  });
}

/** Stored, or typed into the file; an empty one a move already cleared holds nothing to keep. */
const holdsValue = (variable: McpServerVariable) =>
  variable.valueRedacted === true || variable.value.length > 0;

const sameAddresses = (
  left: ReadonlyArray<string | undefined>,
  right: ReadonlyArray<string | undefined>,
) =>
  left.length === right.length &&
  left.every((address, index) => secretDestination(address) === secretDestination(right[index]));

export type McpSecretChange =
  | { readonly kind: "write"; readonly secretName: string; readonly value: string }
  | { readonly kind: "copy"; readonly secretName: string; readonly from: string }
  | { readonly kind: "remove"; readonly secretName: string };

export interface PlanMcpServerSecretsOptions {
  /** Keep local stored secrets when an incoming sync carries `{ value: "", sensitive: true }`. */
  readonly preserveLocalOnEmptySensitive?: boolean;
}

/**
 * The secret-store changes from `current` to `next`, and the redacted settings to persist.
 * A redacted variable keeps its secret (moved when `storedAs` names a rename, or taken from
 * a hand-edited inline value) only while the addresses in `sentTo` stay; a typed value replaces
 * it; a `SecretReference` drops any local copy; empty or non-sensitive removes it.
 */
export function planMcpServerSecrets(
  current: ServerSettings,
  next: ServerSettings,
  options?: PlanMcpServerSecretsOptions,
): { readonly settings: ServerSettings; readonly changes: ReadonlyArray<McpSecretChange> } {
  const stored = new Map<string, VariableSite>();
  for (const site of variableSites(current)) {
    if (site.variable.sensitive && site.variable.secret === undefined) {
      stored.set(siteSecretName(site), site);
    }
  }
  const changes: McpSecretChange[] = [];
  const kept = new Set<string>();
  const settings = mapVariables(next, (site) => {
    const secretName = siteSecretName(site);
    const { valueRedacted: _omit, storedAs, secret, ...plain } = site.variable;
    if (secret !== undefined) {
      return { ...plain, value: "", sensitive: true, secret };
    }
    if (!plain.sensitive) return plain;
    const redacted = { ...plain, value: "", valueRedacted: true };
    if (plain.value.length > 0) {
      kept.add(secretName);
      changes.push({ kind: "write", secretName, value: plain.value });
      return redacted;
    }
    const keepEmptySensitive =
      site.variable.valueRedacted === true || options?.preserveLocalOnEmptySensitive === true;
    if (!keepEmptySensitive) return plain;
    const from =
      storedAs === undefined
        ? secretName
        : siteSecretName({
            ...site,
            server: storedAs.server,
            variable: { ...plain, name: storedAs.variable },
          });
    const previousSite = stored.get(from);
    if (
      previousSite === undefined ||
      !holdsValue(previousSite.variable) ||
      !sameAddresses(previousSite.sentTo, site.sentTo)
    ) {
      return plain;
    }
    const previous = previousSite.variable;
    kept.add(secretName);
    if (!previous.valueRedacted && previous.value.length > 0) {
      changes.push({ kind: "write", secretName, value: previous.value });
    } else if (from !== secretName) {
      changes.push({ kind: "copy", secretName, from });
    }
    return redacted;
  });
  for (const secretName of stored.keys()) {
    if (!kept.has(secretName)) changes.push({ kind: "remove", secretName });
  }
  return { settings, changes };
}

/**
 * Each redacted variable with no stored secret shown as empty, with its `server variable`. A server
 * renamed by hand in settings.json leaves its secrets under the old name.
 */
export function forgetMissingMcpServerSecrets(
  settings: ServerSettings,
  stored: ReadonlySet<string>,
): { readonly settings: ServerSettings; readonly missing: ReadonlyArray<string> } {
  const missing: string[] = [];
  const next = mapVariables(settings, (site) => {
    const { valueRedacted, ...rest } = site.variable;
    // A value typed into the file, a SecretReference, or an unredacted synced slot stays intact.
    if (
      !rest.sensitive ||
      rest.secret !== undefined ||
      !valueRedacted ||
      rest.value.length > 0 ||
      stored.has(siteSecretName(site))
    ) {
      return site.variable;
    }
    missing.push(`${site.server} ${rest.name}`);
    return { ...rest, value: "" };
  });
  return { settings: missing.length === 0 ? settings : next, missing };
}

/**
 * Whether a server variable holds a secret value itself, rather than one kept in the store. A
 * value is used as written even beside `valueRedacted`.
 */
export function mcpServerHoldsSecret(settings: ServerSettings): boolean {
  for (const { variable } of variableSites(settings)) {
    if (variable.sensitive && variable.value !== "") return true;
  }
  return false;
}

/** The secret names whose values `materializeMcpServerSecrets` needs. */
export function mcpServerSecretNames(settings: ServerSettings): ReadonlyArray<string> {
  const names: string[] = [];
  for (const site of variableSites(settings)) {
    if (
      site.variable.sensitive &&
      site.variable.secret === undefined &&
      site.variable.valueRedacted &&
      site.variable.value.length === 0
    ) {
      names.push(siteSecretName(site));
    }
  }
  return names;
}

/** Every secret provider reference held by any environment or project MCP server. */
export function collectMcpServerSecretReferences(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
): ReadonlyArray<SecretReference> {
  const references: Array<SecretReference> = [];
  for (const site of variableSites(settings)) {
    if (site.variable.secret !== undefined) references.push(site.variable.secret);
  }
  return references;
}

/** Settings with stored secret values filled back in, for server-side consumers. */
export function materializeMcpServerSecrets(
  settings: ServerSettings,
  secrets: ReadonlyMap<string, string>,
): ServerSettings {
  if (secrets.size === 0) return settings;
  return mapVariables(settings, (site) => {
    // A value typed into the file wins over a stored one; SecretReferences resolve via SecretResolver.
    if (
      !site.variable.sensitive ||
      site.variable.secret !== undefined ||
      !site.variable.valueRedacted ||
      site.variable.value.length > 0
    ) {
      return site.variable;
    }
    return { ...site.variable, value: secrets.get(siteSecretName(site)) ?? "" };
  });
}

/**
 * Resolves every MCP `SecretReference` (stdio `env`, http `headers`, and OAuth `clientSecret`)
 * through `resolver` in one batch. Unreadable or empty answers keep `value: ""` and `secret`.
 */
export const resolveMcpServerSecrets = Effect.fn("McpServerSecrets.resolve")(function* (
  resolver: SecretResolver.SecretResolver["Service"],
  settings: ServerSettings,
) {
  const pending: Array<{ readonly key: string; readonly reference: SecretReference }> = [];
  for (const site of variableSites(settings)) {
    if (site.variable.secret !== undefined) {
      pending.push({ key: siteSecretName(site), reference: site.variable.secret });
    }
  }
  if (pending.length === 0) return settings;
  const values = yield* resolver.read(pending.map(({ reference }) => reference));
  const resolvedByKey = new Map<string, string>();
  pending.forEach(({ key }, index) => {
    const value = values[index];
    if (value !== undefined && value.trim() !== "") {
      resolvedByKey.set(key, value);
    }
  });
  if (resolvedByKey.size === 0) return settings;
  return mapVariables(settings, (site) => {
    if (site.variable.secret === undefined) return site.variable;
    const value = resolvedByKey.get(siteSecretName(site));
    return value === undefined ? site.variable : { ...site.variable, value };
  });
});
