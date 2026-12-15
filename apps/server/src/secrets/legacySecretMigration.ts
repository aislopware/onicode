import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { PROVIDER_SECRET_FIELDS } from "../settingsSecrets.ts";

const ALL_PROVIDER_SECRET_FIELDS: ReadonlySet<string> = new Set(
  Array.from(PROVIDER_SECRET_FIELDS.values()).flat(),
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recognizes the retired legacy `SecretReference` wire/storage shape `{ provider: string, reference: string }`.
 */
export function isLegacySecretReference(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 2 && typeof value.provider === "string" && typeof value.reference === "string"
  );
}

export interface LegacySettingsSanitizationResult {
  readonly sanitized: unknown;
  readonly modified: boolean;
  readonly clearedPaths: ReadonlyArray<string>;
  readonly disabledProviders: ReadonlyArray<string>;
  readonly disabledMcpServers: ReadonlyArray<string>;
  readonly disabledTextGenerators: ReadonlyArray<string>;
  readonly disabledUsageLimitSources: ReadonlyArray<string>;
  readonly droppedDeviceHosts: ReadonlyArray<string>;
  readonly retiredSourceControlHosts: ReadonlyArray<string>;
}

export interface LegacyProfileSyncSanitizationResult {
  readonly value: unknown;
  readonly hadLegacyRef: boolean;
}

function sanitizeCloudSpeechRecord(
  record: Record<string, unknown>,
  basePath: string,
  clearedPaths: Array<string>,
): {
  readonly value: Record<string, unknown>;
  readonly changed: boolean;
  readonly hadRef: boolean;
} {
  let changed = false;
  let hadRef = false;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (isLegacySecretReference(entry)) {
      changed = true;
      hadRef = true;
      clearedPaths.push(`${basePath}.${key}`);
      // Keep keys with empty string so CloudSpeechCredentials' required-key schema round-trips cleanly.
      next[key] = "";
      continue;
    }
    next[key] = entry;
  }
  return { value: changed ? next : record, changed, hadRef };
}

function sanitizeRecursiveValue(
  value: unknown,
  pathPrefix: string,
  clearedPaths: Array<string>,
): { readonly value: unknown; readonly changed: boolean } {
  if (isLegacySecretReference(value)) {
    clearedPaths.push(pathPrefix);
    return { value: "", changed: true };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item, idx) => {
      const res = sanitizeRecursiveValue(item, `${pathPrefix}[${idx}]`, clearedPaths);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (isPlainRecord(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const res = sanitizeRecursiveValue(entry, `${pathPrefix}.${key}`, clearedPaths);
      if (res.changed) changed = true;
      next[key] = res.value;
    }
    return { value: changed ? next : value, changed };
  }
  return { value, changed: false };
}

function sanitizeNamedSecretFields(
  record: Record<string, unknown>,
  allowedFields: ReadonlySet<string>,
  pathPrefix: string,
  clearedPaths: Array<string>,
): { readonly value: Record<string, unknown>; readonly changed: boolean } {
  let changed = false;
  const next: Record<string, unknown> = { ...record };
  for (const [key, entry] of Object.entries(record)) {
    if (!allowedFields.has(key)) continue;
    if (isLegacySecretReference(entry)) {
      changed = true;
      clearedPaths.push(`${pathPrefix}.${key}`);
      next[key] = "";
    }
  }
  return { value: changed ? next : record, changed };
}

function sanitizeMcpVariable(
  variable: unknown,
  pathPrefix: string,
  clearedPaths: Array<string>,
): { readonly value: unknown; readonly hadRef: boolean; readonly changed: boolean } {
  if (!isPlainRecord(variable)) return { value: variable, hadRef: false, changed: false };
  if (!("secret" in variable)) return { value: variable, hadRef: false, changed: false };
  const hadRef = isLegacySecretReference(variable.secret);
  if (hadRef) {
    clearedPaths.push(pathPrefix);
  }
  const { secret: _omitSecret, valueRedacted: _omitRedacted, ...rest } = variable;
  if (hadRef) {
    return {
      value: { ...rest, value: "", sensitive: true },
      hadRef: true,
      changed: true,
    };
  }
  return {
    value: {
      ...rest,
      ...(variable.valueRedacted === undefined ? {} : { valueRedacted: variable.valueRedacted }),
    },
    hadRef: false,
    changed: true,
  };
}

function sanitizeMcpServersMap(
  servers: unknown,
  basePath: string,
  clearedPaths: Array<string>,
  disabledMcpServers: Array<string>,
  disabledBaseServerNames?: ReadonlySet<string>,
): { readonly value: unknown; readonly changed: boolean; readonly hadRef: boolean } {
  if (!isPlainRecord(servers)) return { value: servers, changed: false, hadRef: false };
  let mapChanged = false;
  let mapHadRef = false;
  const nextServers: Record<string, unknown> = {};
  for (const [serverName, rawServer] of Object.entries(servers)) {
    if (!isPlainRecord(rawServer)) {
      nextServers[serverName] = rawServer;
      continue;
    }
    if (!isPlainRecord(rawServer.transport)) {
      // A project override without its own transport only toggles an environment server.
      // Keep it disabled if migration just cleared a retired reference on that base server.
      if (disabledBaseServerNames?.has(serverName) && rawServer.enabled === true) {
        mapChanged = true;
        disabledMcpServers.push(`${basePath}.${serverName}`);
        nextServers[serverName] = { ...rawServer, enabled: false };
      } else {
        nextServers[serverName] = rawServer;
      }
      continue;
    }
    const transport = rawServer.transport;
    let serverChanged = false;
    let serverHadRef = false;
    let nextTransport = transport;

    // Sanitize env/headers/oauth regardless of whether `transport.type` is present
    // (partial managed-policy sub-paths may omit sibling keys such as `type`).
    if (Array.isArray(transport.env)) {
      let envChanged = false;
      const nextEnv = transport.env.map((v, idx) => {
        const res = sanitizeMcpVariable(
          v,
          `${basePath}.${serverName}.transport.env[${idx}]`,
          clearedPaths,
        );
        if (res.changed) envChanged = true;
        if (res.hadRef) serverHadRef = true;
        return res.value;
      });
      if (envChanged) {
        serverChanged = true;
        nextTransport = { ...nextTransport, env: nextEnv };
      }
    }
    if (Array.isArray(transport.headers)) {
      let headersChanged = false;
      const nextHeaders = transport.headers.map((v, idx) => {
        const res = sanitizeMcpVariable(
          v,
          `${basePath}.${serverName}.transport.headers[${idx}]`,
          clearedPaths,
        );
        if (res.changed) headersChanged = true;
        if (res.hadRef) serverHadRef = true;
        return res.value;
      });
      if (headersChanged) {
        serverChanged = true;
        nextTransport = { ...nextTransport, headers: nextHeaders };
      }
    }
    if (isPlainRecord(transport.oauth) && isPlainRecord(transport.oauth.clientSecret)) {
      const res = sanitizeMcpVariable(
        transport.oauth.clientSecret,
        `${basePath}.${serverName}.transport.oauth.clientSecret`,
        clearedPaths,
      );
      if (res.changed) {
        serverChanged = true;
        if (res.hadRef) serverHadRef = true;
        nextTransport = {
          ...nextTransport,
          oauth: { ...transport.oauth, clientSecret: res.value },
        };
      }
    }

    if (serverChanged) {
      mapChanged = true;
      if (serverHadRef) {
        mapHadRef = true;
        disabledMcpServers.push(`${basePath}.${serverName}`);
        nextServers[serverName] = { ...rawServer, transport: nextTransport, enabled: false };
      } else {
        nextServers[serverName] = { ...rawServer, transport: nextTransport };
      }
    } else {
      nextServers[serverName] = rawServer;
    }
  }
  return { value: mapChanged ? nextServers : servers, changed: mapChanged, hadRef: mapHadRef };
}

function sanitizeProviderInstanceEntry(
  instanceId: string,
  rawInstance: unknown,
  clearedPaths: Array<string>,
  disabledProviders: Array<string>,
  driverHint?: string,
): { readonly value: unknown; readonly changed: boolean; readonly hadRef: boolean } {
  if (!isPlainRecord(rawInstance)) return { value: rawInstance, changed: false, hadRef: false };
  let changed = false;
  let hadRef = false;
  const next: Record<string, unknown> = { ...rawInstance };
  const driver = typeof rawInstance.driver === "string" ? rawInstance.driver : driverHint;
  const knownSecretFields =
    driver !== undefined && PROVIDER_SECRET_FIELDS.has(driver)
      ? new Set(PROVIDER_SECRET_FIELDS.get(driver) ?? [])
      : ALL_PROVIDER_SECRET_FIELDS;

  if (isPlainRecord(rawInstance.config)) {
    const configRes = sanitizeNamedSecretFields(
      rawInstance.config,
      knownSecretFields,
      `providerInstances.${instanceId}.config`,
      clearedPaths,
    );
    if (configRes.changed) {
      changed = true;
      hadRef = true;
      next.config = configRes.value;
    }
  }

  // Legacy pre-`providerInstances` driver blobs placed config secret fields directly at top level.
  if (driverHint !== undefined) {
    const topSecretRes = sanitizeNamedSecretFields(
      next,
      knownSecretFields,
      `providers.${driverHint}`,
      clearedPaths,
    );
    if (topSecretRes.changed) {
      changed = true;
      hadRef = true;
      Object.assign(next, topSecretRes.value);
    }
  }

  if (Array.isArray(rawInstance.environment)) {
    let envChanged = false;
    const nextEnv: Array<unknown> = [];
    for (let idx = 0; idx < rawInstance.environment.length; idx += 1) {
      const entry = rawInstance.environment[idx];
      if (!isPlainRecord(entry)) {
        nextEnv.push(entry);
        continue;
      }
      const valueIsRef = isLegacySecretReference(entry.value);
      const secretIsRef = "secret" in entry && isLegacySecretReference(entry.secret);
      if (valueIsRef || secretIsRef) {
        envChanged = true;
        hadRef = true;
        const varName = typeof entry.name === "string" ? entry.name : String(idx);
        clearedPaths.push(`providerInstances.${instanceId}.environment.${varName}`);
        // Drop the variable rather than launching with NAME="" or inheriting a stale env var.
        continue;
      }
      if ("secret" in entry) {
        envChanged = true;
        const { secret: _omit, ...rest } = entry;
        nextEnv.push(rest);
        continue;
      }
      nextEnv.push(entry);
    }
    if (envChanged) {
      changed = true;
      next.environment = nextEnv;
    }
  }

  if (hadRef) {
    disabledProviders.push(instanceId);
    // Fail closed so a provider whose vault reference was retired cannot silently fall back
    // to inherited shell environment credentials or `~/.codex`.
    next.enabled = false;
  }

  return { value: changed ? next : rawInstance, changed, hadRef };
}

function sanitizeSourceControlHostEntry(
  kind: string,
  rawHost: unknown,
  pathPrefix: string,
  clearedPaths: Array<string>,
  retiredSourceControlHosts: Array<string>,
): { readonly value: unknown; readonly changed: boolean; readonly hadRef: boolean } {
  if (!isPlainRecord(rawHost)) return { value: rawHost, changed: false, hadRef: false };
  let changed = false;
  let hadRef = false;
  const next: Record<string, unknown> = { ...rawHost };

  // Host-map providers (`tokens: Record<host, SettingsSecretValue>` such as GitHub, TanStack):
  // clear the retired token and fail closed by disabling that hostname in `hosts`.
  if (isPlainRecord(rawHost.tokens)) {
    let tokensChanged = false;
    const nextTokens: Record<string, unknown> = { ...rawHost.tokens };
    const disabledHosts: Array<string> = [];
    for (const [hostname, tokenVal] of Object.entries(rawHost.tokens)) {
      if (isLegacySecretReference(tokenVal)) {
        tokensChanged = true;
        hadRef = true;
        delete nextTokens[hostname];
        disabledHosts.push(hostname);
        clearedPaths.push(`${pathPrefix}.tokens.${hostname}`);
        retiredSourceControlHosts.push(`${kind}:${hostname}`);
      }
    }
    if (tokensChanged) {
      changed = true;
      next.tokens = nextTokens;
      const existingHosts = isPlainRecord(rawHost.hosts) ? rawHost.hosts : {};
      const nextHosts: Record<string, unknown> = { ...existingHosts };
      for (const hostname of disabledHosts) {
        const existingChoice = isPlainRecord(existingHosts[hostname])
          ? existingHosts[hostname]
          : {};
        nextHosts[hostname] = { ...existingChoice, enabled: false };
      }
      next.hosts = nextHosts;
    }
  }

  // Flat-token providers (Bitbucket `accessToken`/`apiToken`, GitCafe `token`):
  // clear the retired reference and mark `credentialRetired: true` so resolvers refuse ambient env/CLI fallback.
  let flatRetired = false;
  for (const [field, fieldVal] of Object.entries(rawHost)) {
    if (field === "tokens" || field === "hosts" || field === "signIns") continue;
    if (isLegacySecretReference(fieldVal)) {
      changed = true;
      hadRef = true;
      flatRetired = true;
      next[field] = "";
      clearedPaths.push(`${pathPrefix}.${field}`);
    }
  }
  if (flatRetired) {
    next.credentialRetired = true;
    retiredSourceControlHosts.push(kind);
  }

  return { value: changed ? next : rawHost, changed, hadRef };
}

function sanitizeDeviceHostsArray(
  hosts: unknown,
  listKey: "easDeviceHosts" | "farmDeviceHosts",
  secretField: "accessToken" | "token",
  clearedPaths: Array<string>,
  droppedDeviceHosts: Array<string>,
): { readonly value: unknown; readonly changed: boolean } {
  if (!Array.isArray(hosts)) return { value: hosts, changed: false };
  let changed = false;
  const kept: Array<unknown> = [];
  for (let idx = 0; idx < hosts.length; idx += 1) {
    const entry = hosts[idx];
    if (isPlainRecord(entry) && isLegacySecretReference(entry[secretField])) {
      changed = true;
      const hostLabel =
        typeof entry.id === "string" && entry.id.length > 0 ? entry.id : String(idx);
      clearedPaths.push(`${listKey}[${idx}].${secretField}`);
      droppedDeviceHosts.push(`${listKey}.${hostLabel}`);
      // Drop the host rather than blanking the token and silently falling back to EXPO_TOKEN / FARM_TOKEN.
      continue;
    }
    kept.push(entry);
  }
  return { value: changed ? kept : hosts, changed };
}

/**
 * Strips retired legacy `secretProviders` and `{ provider, reference }` entries from raw `settings.json`,
 * failing closed on affected providers, MCP servers, generators, usage sources, source-control hosts, and device hosts.
 */
export function sanitizeLegacySettingsJson(raw: unknown): LegacySettingsSanitizationResult {
  if (!isPlainRecord(raw)) {
    return {
      sanitized: raw,
      modified: false,
      clearedPaths: [],
      disabledProviders: [],
      disabledMcpServers: [],
      disabledTextGenerators: [],
      disabledUsageLimitSources: [],
      droppedDeviceHosts: [],
      retiredSourceControlHosts: [],
    };
  }

  let modified = false;
  const clearedPaths: Array<string> = [];
  const disabledProviders: Array<string> = [];
  const disabledMcpServers: Array<string> = [];
  const disabledTextGenerators: Array<string> = [];
  const disabledUsageLimitSources: Array<string> = [];
  const droppedDeviceHosts: Array<string> = [];
  const retiredSourceControlHosts: Array<string> = [];
  const next: Record<string, unknown> = { ...raw };

  if ("secretProviders" in next) {
    delete next.secretProviders;
    modified = true;
    clearedPaths.push("secretProviders");
  }

  if (isPlainRecord(next.cloudSpeechCredentials)) {
    const res = sanitizeCloudSpeechRecord(
      next.cloudSpeechCredentials,
      "cloudSpeechCredentials",
      clearedPaths,
    );
    if (res.changed) {
      modified = true;
      next.cloudSpeechCredentials = res.value;
    }
  }

  if (isPlainRecord(next.providerInstances)) {
    let instancesChanged = false;
    const nextInstances: Record<string, unknown> = {};
    for (const [id, entry] of Object.entries(next.providerInstances)) {
      const res = sanitizeProviderInstanceEntry(id, entry, clearedPaths, disabledProviders);
      if (res.changed) instancesChanged = true;
      nextInstances[id] = res.value;
    }
    if (instancesChanged) {
      modified = true;
      next.providerInstances = nextInstances;
    }
  }

  if (isPlainRecord(next.providers)) {
    let legacyProvidersChanged = false;
    const nextProviders: Record<string, unknown> = {};
    for (const [driver, entry] of Object.entries(next.providers)) {
      const res = sanitizeProviderInstanceEntry(
        driver,
        entry,
        clearedPaths,
        disabledProviders,
        driver,
      );
      if (res.changed) legacyProvidersChanged = true;
      nextProviders[driver] = res.value;
    }
    if (legacyProvidersChanged) {
      modified = true;
      next.providers = nextProviders;
    }
  }

  const disabledRootMcpNames = new Set<string>();
  if ("mcpServers" in next) {
    const beforeDisabled = disabledMcpServers.length;
    const res = sanitizeMcpServersMap(
      next.mcpServers,
      "mcpServers",
      clearedPaths,
      disabledMcpServers,
    );
    if (res.changed) {
      modified = true;
      next.mcpServers = res.value;
      for (let i = beforeDisabled; i < disabledMcpServers.length; i += 1) {
        const entryPath = disabledMcpServers[i];
        if (entryPath?.startsWith("mcpServers.")) {
          disabledRootMcpNames.add(entryPath.slice("mcpServers.".length));
        }
      }
    }
  }

  const disabledProviderIds = new Set(disabledProviders);
  if (isPlainRecord(next.projectSettingsOverrides)) {
    let projChanged = false;
    const nextProj: Record<string, unknown> = {};
    for (const [projectId, override] of Object.entries(next.projectSettingsOverrides)) {
      if (!isPlainRecord(override)) {
        nextProj[projectId] = override;
        continue;
      }
      let nextOverride = override;
      let overrideChanged = false;
      if ("mcpServers" in override) {
        const res = sanitizeMcpServersMap(
          override.mcpServers,
          `projectSettingsOverrides.${projectId}.mcpServers`,
          clearedPaths,
          disabledMcpServers,
          disabledRootMcpNames,
        );
        if (res.changed) {
          overrideChanged = true;
          nextOverride = { ...nextOverride, mcpServers: res.value };
        }
      }
      if (disabledProviderIds.size > 0 && isPlainRecord(override.providerInstances)) {
        let projProvidersChanged = false;
        const nextProjProviders: Record<string, unknown> = {};
        for (const [providerId, entry] of Object.entries(override.providerInstances)) {
          if (
            disabledProviderIds.has(providerId) &&
            isPlainRecord(entry) &&
            entry.enabled === true
          ) {
            projProvidersChanged = true;
            nextProjProviders[providerId] = { ...entry, enabled: false };
          } else {
            nextProjProviders[providerId] = entry;
          }
        }
        if (projProvidersChanged) {
          overrideChanged = true;
          nextOverride = { ...nextOverride, providerInstances: nextProjProviders };
        }
      }
      if (overrideChanged) {
        projChanged = true;
      }
      nextProj[projectId] = nextOverride;
    }
    if (projChanged) {
      modified = true;
      next.projectSettingsOverrides = nextProj;
    }
  }

  if (isPlainRecord(next.textGenerators)) {
    let changed = false;
    const nextGens: Record<string, unknown> = {};
    for (const [id, entry] of Object.entries(next.textGenerators)) {
      const before = clearedPaths.length;
      const res = sanitizeRecursiveValue(entry, `textGenerators.${id}`, clearedPaths);
      if (res.changed) {
        changed = true;
        if (isPlainRecord(res.value) && clearedPaths.length > before) {
          disabledTextGenerators.push(id);
          nextGens[id] = { ...res.value, enabled: false };
        } else {
          nextGens[id] = res.value;
        }
      } else {
        nextGens[id] = entry;
      }
    }
    if (changed) {
      modified = true;
      next.textGenerators = nextGens;
    }
  }

  if (isPlainRecord(next.usageLimitSources)) {
    let changed = false;
    const nextSources: Record<string, unknown> = {};
    for (const [id, entry] of Object.entries(next.usageLimitSources)) {
      const before = clearedPaths.length;
      const res = sanitizeRecursiveValue(entry, `usageLimitSources.${id}`, clearedPaths);
      if (res.changed) {
        changed = true;
        if (isPlainRecord(res.value) && clearedPaths.length > before) {
          disabledUsageLimitSources.push(id);
          nextSources[id] = { ...res.value, enabled: false };
        } else {
          nextSources[id] = res.value;
        }
      } else {
        nextSources[id] = entry;
      }
    }
    if (changed) {
      modified = true;
      next.usageLimitSources = nextSources;
    }
  }

  if (isPlainRecord(next.sourceControlHosts)) {
    let changed = false;
    const nextHosts: Record<string, unknown> = {};
    for (const [kind, entry] of Object.entries(next.sourceControlHosts)) {
      const res = sanitizeSourceControlHostEntry(
        kind,
        entry,
        `sourceControlHosts.${kind}`,
        clearedPaths,
        retiredSourceControlHosts,
      );
      if (res.changed) changed = true;
      nextHosts[kind] = res.value;
    }
    if (changed) {
      modified = true;
      next.sourceControlHosts = nextHosts;
    }
  }

  // Pre-`sourceControlHosts` top-level `github` and `bitbucket` blocks.
  for (const legacyKind of ["github", "bitbucket"] as const) {
    if (!(legacyKind in next)) continue;
    const res = sanitizeSourceControlHostEntry(
      legacyKind,
      next[legacyKind],
      legacyKind,
      clearedPaths,
      retiredSourceControlHosts,
    );
    if (res.changed) {
      modified = true;
      next[legacyKind] = res.value;
    }
  }

  if ("easDeviceHosts" in next) {
    const res = sanitizeDeviceHostsArray(
      next.easDeviceHosts,
      "easDeviceHosts",
      "accessToken",
      clearedPaths,
      droppedDeviceHosts,
    );
    if (res.changed) {
      modified = true;
      next.easDeviceHosts = res.value;
    }
  }

  if ("farmDeviceHosts" in next) {
    const res = sanitizeDeviceHostsArray(
      next.farmDeviceHosts,
      "farmDeviceHosts",
      "token",
      clearedPaths,
      droppedDeviceHosts,
    );
    if (res.changed) {
      modified = true;
      next.farmDeviceHosts = res.value;
    }
  }

  return {
    sanitized: modified ? next : raw,
    modified,
    clearedPaths,
    disabledProviders,
    disabledMcpServers,
    disabledTextGenerators,
    disabledUsageLimitSources,
    droppedDeviceHosts,
    retiredSourceControlHosts,
  };
}

/**
 * Strips legacy `SecretReference` / `secret` / `secretReferences` fields from historical immutable
 * Profile Sync entries before schema decoding so older entries never stall in `holdMalformedEntry`,
 * and reports `hadLegacyRef` so `ProfileProjector` can fail closed accurately without disabling
 * entries that hold a working local literal credential.
 */
export function sanitizeLegacyProfileSyncPayload(
  ns: string,
  payload: unknown,
  key?: string,
): LegacyProfileSyncSanitizationResult {
  if (!isPlainRecord(payload)) return { value: payload, hadLegacyRef: false };
  const cleared: Array<string> = [];

  if (ns === "provider" || ns === "provider-exec") {
    const res = sanitizeProviderInstanceEntry(key ?? ns, payload, cleared, []);
    return { value: res.value, hadLegacyRef: res.hadRef };
  }

  if (ns === "mcp" || (ns === "repo-exec" && key !== undefined && key.includes("/mcp/"))) {
    const wrapped = sanitizeMcpServersMap({ entry: payload }, ns, cleared, []);
    return {
      value: isPlainRecord(wrapped.value) ? wrapped.value.entry : payload,
      hadLegacyRef: wrapped.hadRef,
    };
  }

  if (ns === "plugin") {
    const hasSecretRefsKey = "secretReferences" in payload;
    const base = hasSecretRefsKey
      ? (() => {
          const { secretReferences: _omit, ...rest } = payload;
          return rest;
        })()
      : payload;
    const res = sanitizeRecursiveValue(base, "plugin", cleared);
    const hadSecretRefs =
      hasSecretRefsKey &&
      isPlainRecord(payload.secretReferences) &&
      Object.keys(payload.secretReferences).length > 0;
    return { value: res.value, hadLegacyRef: hadSecretRefs || cleared.length > 0 };
  }

  if (ns === "settings-exec") {
    if (key === "cloudSpeechCredentials") {
      const res = sanitizeCloudSpeechRecord(payload, "cloudSpeechCredentials", cleared);
      return { value: res.value, hadLegacyRef: res.hadRef };
    }
    if (isPlainRecord(payload.cloudSpeechCredentials)) {
      const res = sanitizeCloudSpeechRecord(
        payload.cloudSpeechCredentials,
        "cloudSpeechCredentials",
        cleared,
      );
      return {
        value: res.changed ? { ...payload, cloudSpeechCredentials: res.value } : payload,
        hadLegacyRef: res.hadRef,
      };
    }
  }

  if (ns === "source-control-exec") {
    const res = sanitizeSourceControlHostEntry(
      key ?? "sourceControl",
      payload,
      `sourceControlHosts.${key ?? "sourceControl"}`,
      cleared,
      [],
    );
    return { value: res.value, hadLegacyRef: res.hadRef };
  }

  if (
    ns === "text-generator" ||
    ns === "usage-source" ||
    ns === "device-host" ||
    ns === "credential"
  ) {
    const res = sanitizeRecursiveValue(payload, ns, cleared);
    return { value: res.value, hadLegacyRef: cleared.length > 0 };
  }

  return { value: payload, hadLegacyRef: false };
}

/**
 * Removes ONLY the retired legacy Bitwarden CLI subfolder (`<secretsDir>/bitwarden`),
 * leaving `ServerSecretStore` (`secretsDir` itself and all other stored secrets) untouched.
 */
export const cleanupLegacyBitwardenCliDir = Effect.fn("secrets.cleanupLegacyBitwardenCliDir")(
  function* (secretsDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const legacyDir = path.join(secretsDir, "bitwarden");
    const exists = yield* fs.exists(legacyDir).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return false;
    yield* fs.remove(legacyDir, { recursive: true, force: true }).pipe(Effect.ignore);
    return true;
  },
);
