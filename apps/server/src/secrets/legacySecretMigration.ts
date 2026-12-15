import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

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
}

function sanitizeOptionalSecretRecord(
  record: Record<string, unknown>,
  basePath: string,
  clearedPaths: Array<string>,
): { readonly value: Record<string, unknown>; readonly changed: boolean } {
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (isLegacySecretReference(entry)) {
      changed = true;
      clearedPaths.push(`${basePath}.${key}`);
      // Delete optionalKey fields rather than writing `""`.
      continue;
    }
    next[key] = entry;
  }
  return { value: changed ? next : record, changed };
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
): { readonly value: unknown; readonly changed: boolean } {
  if (!isPlainRecord(servers)) return { value: servers, changed: false };
  let mapChanged = false;
  const nextServers: Record<string, unknown> = {};
  for (const [serverName, rawServer] of Object.entries(servers)) {
    if (!isPlainRecord(rawServer) || !isPlainRecord(rawServer.transport)) {
      nextServers[serverName] = rawServer;
      continue;
    }
    const transport = rawServer.transport;
    let serverChanged = false;
    let serverHadRef = false;
    let nextTransport = transport;

    if (transport.type === "stdio" && Array.isArray(transport.env)) {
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
    } else if (transport.type === "http") {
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
    }

    if (serverChanged) {
      mapChanged = true;
      if (serverHadRef) {
        disabledMcpServers.push(`${basePath}.${serverName}`);
        nextServers[serverName] = { ...rawServer, transport: nextTransport, enabled: false };
      } else {
        nextServers[serverName] = { ...rawServer, transport: nextTransport };
      }
    } else {
      nextServers[serverName] = rawServer;
    }
  }
  return { value: mapChanged ? nextServers : servers, changed: mapChanged };
}

function sanitizeProviderInstanceEntry(
  instanceId: string,
  rawInstance: unknown,
  clearedPaths: Array<string>,
  disabledProviders: Array<string>,
): { readonly value: unknown; readonly changed: boolean } {
  if (!isPlainRecord(rawInstance)) return { value: rawInstance, changed: false };
  let changed = false;
  let hadRef = false;
  const next: Record<string, unknown> = { ...rawInstance };

  if ("config" in rawInstance) {
    const configRes = sanitizeRecursiveValue(
      rawInstance.config,
      `providerInstances.${instanceId}.config`,
      clearedPaths,
    );
    if (configRes.changed) {
      changed = true;
      hadRef = true;
      next.config = configRes.value;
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

  return { value: changed ? next : rawInstance, changed };
}

/**
 * Strips retired legacy `secretProviders` config and `{ provider, reference }` objects from raw
 * parsed `settings.json` before schema decoding.
 *
 * Affected provider instances, MCP servers, and text generators are disabled (`enabled: false`)
 * so they fail closed rather than silently falling back to ambient environment credentials.
 */
export function sanitizeLegacySettingsJson(raw: unknown): LegacySettingsSanitizationResult {
  if (!isPlainRecord(raw)) {
    return {
      sanitized: raw,
      modified: false,
      clearedPaths: [],
      disabledProviders: [],
      disabledMcpServers: [],
    };
  }

  let modified = false;
  const clearedPaths: Array<string> = [];
  const disabledProviders: Array<string> = [];
  const disabledMcpServers: Array<string> = [];
  const next: Record<string, unknown> = { ...raw };

  if ("secretProviders" in next) {
    delete next.secretProviders;
    modified = true;
    clearedPaths.push("secretProviders");
  }

  if (isPlainRecord(next.cloudSpeechCredentials)) {
    const res = sanitizeOptionalSecretRecord(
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

  if ("mcpServers" in next) {
    const res = sanitizeMcpServersMap(
      next.mcpServers,
      "mcpServers",
      clearedPaths,
      disabledMcpServers,
    );
    if (res.changed) {
      modified = true;
      next.mcpServers = res.value;
    }
  }

  if (isPlainRecord(next.projectSettingsOverrides)) {
    let projChanged = false;
    const nextProj: Record<string, unknown> = {};
    for (const [projectId, override] of Object.entries(next.projectSettingsOverrides)) {
      if (isPlainRecord(override) && "mcpServers" in override) {
        const res = sanitizeMcpServersMap(
          override.mcpServers,
          `projectSettingsOverrides.${projectId}.mcpServers`,
          clearedPaths,
          disabledMcpServers,
        );
        if (res.changed) {
          projChanged = true;
          nextProj[projectId] = { ...override, mcpServers: res.value };
          continue;
        }
      }
      nextProj[projectId] = override;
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
        nextGens[id] =
          isPlainRecord(res.value) && clearedPaths.length > before
            ? { ...res.value, enabled: false }
            : res.value;
      } else {
        nextGens[id] = entry;
      }
    }
    if (changed) {
      modified = true;
      next.textGenerators = nextGens;
    }
  }

  // Remaining top-level fields (`providers`, `usageLimitSources`, `sourceControlHosts`,
  // `easDeviceHosts`, `farmDeviceHosts`, etc.): sanitize any remaining `{ provider, reference }`.
  for (const key of [
    "providers",
    "usageLimitSources",
    "sourceControlHosts",
    "easDeviceHosts",
    "farmDeviceHosts",
  ]) {
    if (!(key in next)) continue;
    const res = sanitizeRecursiveValue(next[key], key, clearedPaths);
    if (res.changed) {
      modified = true;
      next[key] = res.value;
    }
  }

  return {
    sanitized: modified ? next : raw,
    modified,
    clearedPaths,
    disabledProviders,
    disabledMcpServers,
  };
}

/**
 * Strips legacy `SecretReference` / `secret` / `secretReferences` fields from historical immutable
 * Profile Sync entries before schema decoding so older entries never stall in `holdMalformedEntry`.
 */
export function sanitizeLegacyProfileSyncPayload(
  ns: string,
  payload: unknown,
  key?: string,
): unknown {
  if (!isPlainRecord(payload)) return payload;
  const cleared: Array<string> = [];

  if (ns === "provider" || ns === "provider-exec") {
    const res = sanitizeProviderInstanceEntry(ns, payload, cleared, []);
    return res.value;
  }

  if (ns === "mcp" || (ns === "repo-exec" && key !== undefined && key.includes("/mcp/"))) {
    const wrapped = sanitizeMcpServersMap({ entry: payload }, ns, cleared, []);
    return isPlainRecord(wrapped.value) ? wrapped.value.entry : payload;
  }

  if (ns === "plugin") {
    if ("secretReferences" in payload) {
      const { secretReferences: _omit, ...rest } = payload;
      return sanitizeRecursiveValue(rest, "plugin", cleared).value;
    }
    return sanitizeRecursiveValue(payload, "plugin", cleared).value;
  }

  if (ns === "settings-exec") {
    if (key === "cloudSpeechCredentials") {
      return sanitizeOptionalSecretRecord(payload, "cloudSpeechCredentials", cleared).value;
    }
    if (isPlainRecord(payload.cloudSpeechCredentials)) {
      const res = sanitizeOptionalSecretRecord(
        payload.cloudSpeechCredentials,
        "cloudSpeechCredentials",
        cleared,
      );
      return res.changed ? { ...payload, cloudSpeechCredentials: res.value } : payload;
    }
  }

  if (ns === "text-generator") {
    const res = sanitizeRecursiveValue(payload, "text-generator", cleared);
    if (res.changed && isPlainRecord(res.value)) {
      return { ...res.value, enabled: false };
    }
    return res.value;
  }

  if (
    ns === "usage-source" ||
    ns === "device-host" ||
    ns === "source-control-exec" ||
    ns === "credential"
  ) {
    return sanitizeRecursiveValue(payload, ns, cleared).value;
  }

  return payload;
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
