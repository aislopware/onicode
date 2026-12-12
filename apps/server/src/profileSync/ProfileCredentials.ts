// @effect-diagnostics nodeBuiltinImport:off -- Credential sync reads/writes owner-only (0600) Antigravity token files and computes deterministic SHA-256 keys.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  type McpServerConfig,
  type McpServerOAuth,
  type McpServerProjectOverride,
  type McpServerVariable,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProfileSyncError,
  type ServerSettings,
  type ServerSettingsPatch,
  isSecretReference,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  isProviderEnvDestinationVariable,
  mapSettingsSecrets,
  SECRET_REDACTED,
} from "../settingsSecrets.ts";
import {
  readSecretFieldValues,
  SOURCE_CONTROL_HOST_SECRET_FIELDS,
  sourceControlHostSecretName,
} from "../sourceControl/sourceControlHostSecrets.ts";
import {
  bytesToBase64,
  base64ToBytes,
  canonicalizeJson,
  tryBase64ToBytes,
  type EncryptedCredentialEnvelope,
} from "./ProfileCrypto.ts";

export const CREDENTIAL_NAMESPACE = "credential";
export const PROFILE_CREDENTIAL_SYNC_KEY = "credential-sync";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

// Exclude installation_id so each synced machine retains its own distinct device identity.
const ANTIGRAVITY_SYNC_TOKEN_FILES = ["acp_token.json", "antigravity-oauth-token"] as const;

const PROVIDER_CREDENTIAL_STORE_DRIVERS: ReadonlyArray<{
  readonly driver: string;
  readonly storeKeys: ReadonlyArray<string>;
}> = [
  { driver: "codex", storeKeys: ["codex-chatgpt", "codex-chatgpt-registration"] },
  { driver: "cursor", storeKeys: ["cursor"] },
];

export type SettingsSecretSlotMeta =
  | {
      readonly kind: "provider-config";
      readonly instanceId: string;
      readonly driver: string;
      readonly field: string;
      readonly serverHost?: string;
    }
  | {
      readonly kind: "provider-env";
      readonly instanceId: string;
      readonly variableName: string;
    }
  | {
      readonly kind: "voice-cloud";
      readonly provider: "openai" | "xai" | "openrouter" | "elevenlabs";
    }
  | {
      readonly kind: "source-control";
      readonly hostKind: string;
      readonly field: string;
      readonly serverHost?: string;
    }
  | {
      readonly kind: "text-generator";
      readonly id: string;
    }
  | {
      readonly kind: "usage-limit-source";
      readonly id: string;
    }
  | {
      readonly kind: "device-host";
      readonly id: string;
    }
  | {
      readonly kind: "farm-device-host";
      readonly id: string;
    };

export type SyncedCredentialPayload =
  | {
      readonly kind: "settings-secret";
      readonly secretName: string;
      readonly value: string;
      readonly destination: string;
      readonly slot?: SettingsSecretSlotMeta;
      readonly originUpdatedAtMs?: number;
    }
  | {
      readonly kind: "mcp-env-secret";
      readonly serverName: string;
      readonly variableKind: "env" | "header" | "oauth";
      readonly variableName: string;
      readonly value: string;
      readonly destination: string;
      readonly originUpdatedAtMs?: number;
    }
  | {
      readonly kind: "mcp-oauth";
      readonly serverName: string;
      readonly url: string;
      readonly destination: string;
      readonly tokenJson: string;
      readonly originUpdatedAtMs?: number;
    }
  | {
      readonly kind: "provider-auth-store";
      readonly driverKey: string;
      readonly instanceId: string;
      readonly destination: string;
      readonly valueB64: string;
      readonly originUpdatedAtMs?: number;
    }
  | {
      readonly kind: "provider-auth-files";
      readonly driver: "antigravity";
      readonly instanceId: string;
      readonly destination: string;
      readonly files: Readonly<Record<string, string>>;
      readonly originUpdatedAtMs?: number;
    }
  | {
      readonly kind: "relay-s3-creds";
      readonly destination: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
      readonly originUpdatedAtMs?: number;
    };

export interface ExtractedCredentialItem {
  readonly key: string;
  readonly payload: SyncedCredentialPayload;
}

export interface RelayS3TargetInfo {
  readonly endpoint: string;
  readonly bucket: string;
}

const b64url = (value: string): string => Buffer.from(value, "utf8").toString("base64url");

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

export function mcpClientOAuthSecretName(serverName: string, url: string): string {
  return `mcp-client-oauth-${sha256Hex(`${serverName}\u0000${url}`).slice(0, 32)}`;
}

export function providerAuthStoreSecretName(driverKey: string, bindingId: string): string {
  return `provider-auth-${sha256Hex(`${driverKey.length}:${driverKey}${bindingId}`)}`;
}

function mcpEnvSecretName(
  serverName: string,
  variableKind: "env" | "header" | "oauth",
  variableName: string,
): string {
  return `mcp-env-${b64url(serverName)}-${variableKind}-${b64url(variableName)}`;
}

function normalizeUrlDestination(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const parsed = URL.parse(trimmed);
  if (parsed === null) return trimmed.toLowerCase();
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.toLowerCase();
}

function relayS3DestinationFingerprint(relayTarget: RelayS3TargetInfo | null | undefined): string {
  if (relayTarget === null || relayTarget === undefined) return "";
  const endpoint = normalizeUrlDestination(relayTarget.endpoint);
  const bucket = relayTarget.bucket.trim();
  if (endpoint.length === 0 || bucket.length === 0) return "";
  return `s3:${endpoint}:${bucket}`;
}

function providerDestinationFingerprint(instance: ProviderInstanceConfig | undefined): string {
  if (instance === undefined) return "";
  const parts: Array<string> = [`driver:${instance.driver}`];
  const config =
    instance.config !== null && typeof instance.config === "object"
      ? (instance.config as Record<string, unknown>)
      : {};
  if (typeof config.serverUrl === "string" && config.serverUrl.trim().length > 0) {
    parts.push(`serverUrl:${normalizeUrlDestination(config.serverUrl)}`);
  }
  if (typeof config.apiEndpoint === "string" && config.apiEndpoint.trim().length > 0) {
    parts.push(`apiEndpoint:${normalizeUrlDestination(config.apiEndpoint)}`);
  }
  const envDest = (instance.environment ?? [])
    .flatMap((entry) => {
      if (!isProviderEnvDestinationVariable(entry.name)) return [];
      if (typeof entry.value === "string" && entry.value.trim().length > 0) {
        return [`${entry.name.toUpperCase()}=${normalizeUrlDestination(entry.value)}`];
      }
      if (isSecretReference(entry.value)) {
        return [`${entry.name.toUpperCase()}=ref:${canonicalizeJson(entry.value)}`];
      }
      return [];
    })
    .sort();
  parts.push(...envDest);
  return parts.join("|");
}

function mcpDestinationFingerprint(
  entry: McpServerConfig | McpServerProjectOverride | undefined,
  variableKind: "env" | "header" | "oauth",
): string {
  const transport = entry?.transport;
  if (transport === undefined) return "";
  if (transport.type === "stdio") {
    return `stdio:${canonicalizeJson([transport.command, transport.args])}`;
  }
  const normalizedUrl = normalizeUrlDestination(transport.url);
  if (normalizedUrl.length === 0) return "";
  if (variableKind === "oauth") {
    const oauthRecord = (transport.oauth ?? {}) as Record<string, unknown>;
    return [
      `http:${normalizedUrl}`,
      `issuer:${normalizeUrlDestination(oauthRecord.issuer)}`,
      `auth:${normalizeUrlDestination(oauthRecord.authorizationEndpoint)}`,
      `token:${normalizeUrlDestination(oauthRecord.tokenEndpoint)}`,
    ].join("|");
  }
  return `http:${normalizedUrl}`;
}

function settingsSecretSlotMap(
  settings: ServerSettings,
): ReadonlyMap<string, SettingsSecretSlotMeta> {
  const map = new Map<string, SettingsSecretSlotMeta>();

  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    const config =
      instance.config !== null &&
      typeof instance.config === "object" &&
      !Array.isArray(instance.config)
        ? (instance.config as Record<string, unknown>)
        : null;
    if (config !== null) {
      for (const field of Object.keys(config)) {
        const val = config[field];
        if (isSecretReference(val)) continue;
        for (const [serverHost] of readSecretFieldValues(val)) {
          const name =
            `provider-config-${b64url(instanceId)}-${b64url(instance.driver)}-${b64url(field)}` +
            (serverHost === null ? "" : `-${b64url(serverHost)}`);
          map.set(name, {
            kind: "provider-config",
            instanceId,
            driver: instance.driver,
            field,
            ...(serverHost !== null ? { serverHost } : {}),
          });
        }
      }
    }
    for (const variable of instance.environment ?? []) {
      if (!variable.sensitive) continue;
      const name = `provider-env-${b64url(instanceId)}-${b64url(variable.name)}`;
      map.set(name, {
        kind: "provider-env",
        instanceId,
        variableName: variable.name,
      });
    }
  }

  for (const [hostKind, fields] of Object.entries(settings.sourceControlHosts)) {
    const secretFields = SOURCE_CONTROL_HOST_SECRET_FIELDS.get(hostKind) ?? [];
    for (const field of secretFields) {
      if (!(field in fields) || isSecretReference(fields[field])) continue;
      for (const [serverHost] of readSecretFieldValues(fields[field])) {
        const name = sourceControlHostSecretName({ kind: hostKind, field, serverHost });
        map.set(name, {
          kind: "source-control",
          hostKind,
          field,
          ...(serverHost !== null ? { serverHost } : {}),
        });
      }
    }
  }

  for (const provider of ["openai", "xai", "openrouter", "elevenlabs"] as const) {
    map.set(`voice-cloud-${provider}`, { kind: "voice-cloud", provider });
  }

  for (const [id] of Object.entries(settings.textGenerators)) {
    const prefix = `text-generator-${b64url(id)}-`;
    map.set(prefix, { kind: "text-generator", id });
  }
  for (const [id] of Object.entries(settings.usageLimitSources)) {
    const prefix = `usage-limit-source-${b64url(id)}`;
    map.set(prefix, { kind: "usage-limit-source", id });
  }
  for (const host of settings.easDeviceHosts) {
    map.set(`device-host-${b64url(host.id)}-`, { kind: "device-host", id: host.id });
  }
  for (const host of settings.farmDeviceHosts) {
    map.set(`farm-device-host-${b64url(host.id)}-`, { kind: "farm-device-host", id: host.id });
  }

  return map;
}

function resolveSlotFromMap(
  secretName: string,
  slotMap: ReadonlyMap<string, SettingsSecretSlotMeta>,
): SettingsSecretSlotMeta | undefined {
  const exact = slotMap.get(secretName);
  if (exact !== undefined) return exact;
  for (const [prefix, meta] of slotMap) {
    if (
      (meta.kind === "text-generator" ||
        meta.kind === "device-host" ||
        meta.kind === "farm-device-host") &&
      secretName.startsWith(prefix)
    ) {
      return meta;
    }
    if (
      meta.kind === "usage-limit-source" &&
      (secretName === prefix || secretName.startsWith(`${prefix}-`))
    ) {
      return meta;
    }
  }
  return undefined;
}

function settingsSecretDestination(
  settings: ServerSettings,
  secretName: string,
  slot?: SettingsSecretSlotMeta,
): string {
  const resolved = slot ?? resolveSlotFromMap(secretName, settingsSecretSlotMap(settings));
  if (resolved !== undefined) {
    switch (resolved.kind) {
      case "provider-config":
      case "provider-env": {
        const instance = settings.providerInstances[resolved.instanceId as ProviderInstanceId];
        return providerDestinationFingerprint(instance);
      }
      case "text-generator": {
        const gen = settings.textGenerators[resolved.id as ProviderInstanceId];
        if (gen === undefined) return "";
        return `text-generator:${gen.kind}:${normalizeUrlDestination(gen.baseUrl)}`;
      }
      case "usage-limit-source": {
        const source =
          settings.usageLimitSources[resolved.id as keyof typeof settings.usageLimitSources];
        if (source === undefined) return "";
        const record = source as Record<string, unknown>;
        return `usage:${normalizeUrlDestination(record.baseUrl ?? record.url ?? record.endpoint)}`;
      }
      case "device-host": {
        const host = settings.easDeviceHosts.find((h) => h.id === resolved.id);
        return host !== undefined ? `eas:${host.id}` : "";
      }
      case "farm-device-host": {
        const host = settings.farmDeviceHosts.find((h) => h.id === resolved.id);
        return host !== undefined ? `farm:${normalizeUrlDestination(host.hubUrl)}` : "";
      }
      case "voice-cloud":
        return `voice:${resolved.provider}`;
      case "source-control": {
        const hostCfg = settings.sourceControlHosts[resolved.hostKind];
        if (hostCfg === undefined) return "";
        return `source-control:${resolved.hostKind}:${resolved.field}:${resolved.serverHost ?? ""}`;
      }
    }
  }
  return "";
}

/**
 * Returns the Class B approval key(s) (`${ns}/${key}`) that must NOT be pending/unapproved
 * before this credential may be materialized locally.
 */
export function credentialOwningClassBTargets(
  payload: SyncedCredentialPayload,
): ReadonlyArray<string> {
  switch (payload.kind) {
    case "mcp-env-secret":
    case "mcp-oauth":
      return [`mcp/${payload.serverName}`];
    case "provider-auth-store":
    case "provider-auth-files":
      return [`provider-exec/${payload.instanceId}`];
    case "relay-s3-creds":
      return ["relay/s3"];
    case "settings-secret": {
      const slot = payload.slot;
      if (slot === undefined) return [];
      switch (slot.kind) {
        case "provider-config":
        case "provider-env":
          return [`provider-exec/${slot.instanceId}`];
        case "voice-cloud":
          return ["settings-exec/cloudSpeechCredentials"];
        case "source-control":
          return [`source-control-exec/${slot.hostKind}`];
        case "text-generator":
          return [`text-generator/${slot.id}`];
        case "usage-limit-source":
          return [`usage-source/${slot.id}`];
        case "device-host":
        case "farm-device-host":
          return [`device-host/${slot.id}`];
      }
    }
  }
}

/**
 * Returns the machine_override_keys (`${ns}/${key}`) that suppress publishing or materializing
 * this credential on a machine that locally overrides the owning resource.
 */
export function credentialOverrideKeys(payload: SyncedCredentialPayload): ReadonlyArray<string> {
  switch (payload.kind) {
    case "mcp-env-secret":
    case "mcp-oauth":
      return [`mcp/${payload.serverName}`, `mcp-switch/${payload.serverName}`];
    case "provider-auth-store":
    case "provider-auth-files":
      return [`provider/${payload.instanceId}`, `provider-exec/${payload.instanceId}`];
    case "relay-s3-creds":
      return ["relay/s3"];
    case "settings-secret": {
      const slot = payload.slot;
      if (slot === undefined) return [];
      switch (slot.kind) {
        case "provider-config":
        case "provider-env":
          return [`provider/${slot.instanceId}`, `provider-exec/${slot.instanceId}`];
        case "voice-cloud":
          return ["settings-exec/cloudSpeechCredentials", "settings/cloudSpeechCredentials"];
        case "source-control":
          return [`source-control-exec/${slot.hostKind}`, `source-control/${slot.hostKind}`];
        case "text-generator":
          return [`text-generator/${slot.id}`];
        case "usage-limit-source":
          return [`usage-source/${slot.id}`];
        case "device-host":
        case "farm-device-host":
          return [`device-host/${slot.id}`];
      }
    }
  }
}

export function credentialPayloadDestination(payload: SyncedCredentialPayload): string {
  return payload.destination;
}

function readAntigravityTokenFiles(
  stateDir: string,
  instanceId: string,
): { readonly files: Readonly<Record<string, string>>; readonly maxMtimeMs: number } | null {
  const instanceHash = sha256Hex(instanceId);
  const acpDir = NodePath.join(
    stateDir,
    "providers",
    "antigravity",
    instanceHash,
    "antigravity-acp",
  );
  const files: Record<string, string> = {};
  let hasTokenFile = false;
  let maxMtimeMs = 0;
  for (const fileName of ANTIGRAVITY_SYNC_TOKEN_FILES) {
    const filePath = NodePath.join(acpDir, fileName);
    let fd: number | null = null;
    try {
      const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
      fd = NodeFS.openSync(filePath, openFlags);
      const stat = NodeFS.fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > 256 * 1024) {
        continue;
      }
      const bytes = NodeFS.readFileSync(fd);
      if (bytes.byteLength === 0 || bytes.byteLength > 256 * 1024) {
        continue;
      }
      files[fileName] = bytesToBase64(Uint8Array.from(bytes));
      if (stat.mtimeMs > maxMtimeMs) {
        maxMtimeMs = stat.mtimeMs;
      }
      hasTokenFile = true;
    } catch {
      // Missing, symlink, or unreadable token file; skip.
    } finally {
      if (fd !== null) {
        try {
          NodeFS.closeSync(fd);
        } catch {
          // Best-effort close.
        }
      }
    }
  }
  return hasTokenFile ? { files, maxMtimeMs } : null;
}

function writeAntigravityTokenFiles(
  stateDir: string,
  instanceId: string,
  files: Readonly<Record<string, string>>,
  platform: string,
): boolean {
  const instanceHash = sha256Hex(instanceId);
  const profileDir = NodePath.join(stateDir, "providers", "antigravity", instanceHash);
  const acpDir = NodePath.join(profileDir, "antigravity-acp");
  let wroteAny = false;
  NodeFS.mkdirSync(acpDir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    try {
      NodeFS.chmodSync(profileDir, 0o700);
      NodeFS.chmodSync(acpDir, 0o700);
    } catch {
      // Best-effort permissions.
    }
  }
  const allowed = new Set<string>(ANTIGRAVITY_SYNC_TOKEN_FILES);
  for (const [fileName, contentB64] of Object.entries(files)) {
    if (!allowed.has(fileName) || typeof contentB64 !== "string") continue;
    let decoded: Uint8Array;
    try {
      decoded = base64ToBytes(contentB64);
    } catch {
      continue;
    }
    if (decoded.byteLength === 0 || decoded.byteLength > 256 * 1024) continue;
    const targetPath = NodePath.join(acpDir, fileName);
    const existing = (() => {
      let readFd: number | null = null;
      try {
        const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
        readFd = NodeFS.openSync(targetPath, openFlags);
        const stat = NodeFS.fstatSync(readFd);
        if (!stat.isFile() || stat.size > 256 * 1024) return null;
        return Uint8Array.from(NodeFS.readFileSync(readFd));
      } catch {
        return null;
      } finally {
        if (readFd !== null) {
          try {
            NodeFS.closeSync(readFd);
          } catch {
            // Best-effort close.
          }
        }
      }
    })();
    if (
      existing !== null &&
      existing.byteLength === decoded.byteLength &&
      Buffer.compare(existing, decoded) === 0
    ) {
      continue;
    }
    const tmpPath = `${targetPath}.sync-${NodeCrypto.randomBytes(6).toString("hex")}`;
    const writeFlags =
      NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL;
    let writeFd: number | null = null;
    try {
      writeFd = NodeFS.openSync(tmpPath, writeFlags, 0o600);
      NodeFS.writeFileSync(writeFd, decoded);
      if (platform !== "win32") {
        try {
          NodeFS.fchmodSync(writeFd, 0o600);
        } catch {
          // Best-effort permissions.
        }
      }
    } finally {
      if (writeFd !== null) {
        NodeFS.closeSync(writeFd);
      }
    }
    NodeFS.renameSync(tmpPath, targetPath);
    wroteAny = true;
  }
  return wroteAny;
}

function secretFileMtimeMs(
  secretStore: ServerSecretStore.ServerSecretStore["Service"] | undefined,
  secretName: string,
): number | null {
  if (secretStore?.directory === undefined) return null;
  try {
    const stat = NodeFS.statSync(NodePath.join(secretStore.directory, `${secretName}.bin`));
    return stat.mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Extracts all syncable local credentials from settings, ServerSecretStore, MCP OAuth,
 * and file-backed provider OAuth tokens (Antigravity, Codex, Cursor).
 */
export const extractLocalSyncableCredentials = Effect.fn(
  "ProfileSync.extractLocalSyncableCredentials",
)(function* (input: {
  readonly settings: ServerSettings;
  readonly secretStore: ServerSecretStore.ServerSecretStore["Service"] | undefined;
  readonly stateDir: string | undefined;
  readonly wallNowMs?: number;
  readonly relayS3Creds?: {
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly sessionToken?: string;
  } | null;
  readonly relayS3Target?: RelayS3TargetInfo | null;
  readonly machineOverrideKeys?: ReadonlySet<string>;
}) {
  const items: Array<ExtractedCredentialItem> = [];
  const seenKeys = new Set<string>();
  const overrides = input.machineOverrideKeys ?? new Set<string>();
  const nowMs = input.wallNowMs ?? (yield* Clock.currentTimeMillis);
  const pushItem = (key: string, payload: SyncedCredentialPayload) => {
    if (seenKeys.has(key)) return;
    const overrideTargets = credentialOverrideKeys(payload);
    if (overrideTargets.some((target) => overrides.has(target))) return;
    if (payload.destination.length === 0) return;
    seenKeys.add(key);
    items.push({ key, payload });
  };

  const readSecretText = (secretName: string) =>
    input.secretStore === undefined
      ? Effect.succeed<string | null>(null)
      : input.secretStore.get(secretName).pipe(
          Effect.map(
            Option.match({
              onNone: () => null,
              onSome: (bytes) => UTF8_DECODER.decode(bytes),
            }),
          ),
          Effect.orElseSucceed(() => null),
        );

  const readSecretBytes = (secretName: string) =>
    input.secretStore === undefined
      ? Effect.succeed<Uint8Array | null>(null)
      : input.secretStore.get(secretName).pipe(
          Effect.map(Option.getOrNull),
          Effect.orElseSucceed(() => null),
        );

  // 1. Settings-backed secrets
  const slotMap = settingsSecretSlotMap(input.settings);
  const settingsSecretSlots: Array<{
    readonly secretName: string;
    readonly inMemoryValue: string;
    readonly redacted: boolean;
  }> = [];
  mapSettingsSecrets(input.settings, (secret) => {
    if (secret.sensitive) {
      settingsSecretSlots.push({
        secretName: secret.secretName,
        inMemoryValue: secret.value,
        redacted: secret.redacted,
      });
    }
    return { value: secret.value, redacted: secret.redacted };
  });

  for (const slot of settingsSecretSlots) {
    let rawValue =
      !slot.redacted && slot.inMemoryValue.length > 0 && slot.inMemoryValue !== SECRET_REDACTED
        ? slot.inMemoryValue
        : null;
    if (rawValue === null) {
      rawValue = yield* readSecretText(slot.secretName);
    }
    if (rawValue === null || rawValue.length === 0) continue;
    const slotMeta = resolveSlotFromMap(slot.secretName, slotMap);
    const destination = settingsSecretDestination(input.settings, slot.secretName, slotMeta);
    pushItem(`settings-secret/${slot.secretName}`, {
      kind: "settings-secret",
      secretName: slot.secretName,
      value: rawValue,
      destination,
      ...(slotMeta !== undefined ? { slot: slotMeta } : {}),
      originUpdatedAtMs: nowMs,
    });
  }

  // 2. Environment-level MCP server static secrets & HTTP MCP OAuth grants
  for (const [serverName, config] of Object.entries(input.settings.mcpServers)) {
    const transport = config.transport;
    if (transport.type === "stdio") {
      const dest = mcpDestinationFingerprint(config, "env");
      for (const variable of transport.env) {
        if (!variable.sensitive || variable.secret !== undefined) continue;
        let value = !variable.valueRedacted && variable.value.length > 0 ? variable.value : null;
        if (value === null) {
          value = yield* readSecretText(mcpEnvSecretName(serverName, "env", variable.name));
        }
        if (value === null || value.length === 0) continue;
        pushItem(`mcp-secret/${b64url(serverName)}/env/${b64url(variable.name)}`, {
          kind: "mcp-env-secret",
          serverName,
          variableKind: "env",
          variableName: variable.name,
          value,
          destination: dest,
          originUpdatedAtMs: nowMs,
        });
      }
    } else if (transport.type === "http") {
      const headerDest = mcpDestinationFingerprint(config, "header");
      for (const variable of transport.headers) {
        if (!variable.sensitive || variable.secret !== undefined) continue;
        let value = !variable.valueRedacted && variable.value.length > 0 ? variable.value : null;
        if (value === null) {
          value = yield* readSecretText(mcpEnvSecretName(serverName, "header", variable.name));
        }
        if (value === null || value.length === 0) continue;
        pushItem(`mcp-secret/${b64url(serverName)}/header/${b64url(variable.name)}`, {
          kind: "mcp-env-secret",
          serverName,
          variableKind: "header",
          variableName: variable.name,
          value,
          destination: headerDest,
          originUpdatedAtMs: nowMs,
        });
      }
      const oauthDest = mcpDestinationFingerprint(config, "oauth");
      const clientSecret = transport.oauth?.clientSecret;
      if (
        clientSecret !== undefined &&
        clientSecret.sensitive &&
        clientSecret.secret === undefined
      ) {
        let value =
          !clientSecret.valueRedacted && clientSecret.value.length > 0 ? clientSecret.value : null;
        if (value === null) {
          value = yield* readSecretText(mcpEnvSecretName(serverName, "oauth", "clientSecret"));
        }
        if (value !== null && value.length > 0) {
          pushItem(`mcp-secret/${b64url(serverName)}/oauth/clientSecret`, {
            kind: "mcp-env-secret",
            serverName,
            variableKind: "oauth",
            variableName: "clientSecret",
            value,
            destination: oauthDest,
            originUpdatedAtMs: nowMs,
          });
        }
      }

      const oauthKey = mcpClientOAuthSecretName(serverName, transport.url);
      const tokenJson = yield* readSecretText(oauthKey);
      if (tokenJson !== null && tokenJson.length > 0) {
        const mtime = secretFileMtimeMs(input.secretStore, oauthKey);
        pushItem(`mcp-oauth/${b64url(serverName)}/${sha256Hex(transport.url).slice(0, 16)}`, {
          kind: "mcp-oauth",
          serverName,
          url: transport.url,
          destination: oauthDest,
          tokenJson,
          originUpdatedAtMs: mtime ?? nowMs,
        });
      }
    }
  }

  // 3. Provider runtime OAuth / auth store credentials (Antigravity file tokens, Codex ChatGPT, Cursor)
  for (const [instanceId, instance] of Object.entries(input.settings.providerInstances)) {
    const providerDest = providerDestinationFingerprint(instance);
    if (instance.driver === "antigravity" && input.stateDir !== undefined) {
      const read = readAntigravityTokenFiles(input.stateDir, instanceId);
      if (read !== null) {
        pushItem(`provider-auth-files/antigravity/${b64url(instanceId)}`, {
          kind: "provider-auth-files",
          driver: "antigravity",
          instanceId,
          destination: providerDest,
          files: read.files,
          originUpdatedAtMs: read.maxMtimeMs > 0 ? read.maxMtimeMs : nowMs,
        });
      }
    }
    const driverEntry = PROVIDER_CREDENTIAL_STORE_DRIVERS.find(
      (entry) => entry.driver === instance.driver,
    );
    if (driverEntry !== undefined) {
      for (const driverKey of driverEntry.storeKeys) {
        const secretName = providerAuthStoreSecretName(driverKey, instanceId);
        const rawBytes = yield* readSecretBytes(secretName);
        if (rawBytes !== null && rawBytes.byteLength > 0) {
          const mtime = secretFileMtimeMs(input.secretStore, secretName);
          pushItem(`provider-auth-store/${driverKey}/${b64url(instanceId)}`, {
            kind: "provider-auth-store",
            driverKey,
            instanceId,
            destination: providerDest,
            valueB64: bytesToBase64(rawBytes),
            originUpdatedAtMs: mtime ?? nowMs,
          });
        }
      }
    }
  }

  // 4. BYO S3 Relay credentials (bound to endpoint + bucket)
  const s3Dest = relayS3DestinationFingerprint(input.relayS3Target);
  if (
    s3Dest.length > 0 &&
    input.relayS3Creds !== undefined &&
    input.relayS3Creds !== null &&
    input.relayS3Creds.accessKeyId.length > 0 &&
    input.relayS3Creds.secretAccessKey.length > 0
  ) {
    pushItem("relay/s3-creds", {
      kind: "relay-s3-creds",
      destination: s3Dest,
      accessKeyId: input.relayS3Creds.accessKeyId,
      secretAccessKey: input.relayS3Creds.secretAccessKey,
      ...(input.relayS3Creds.sessionToken !== undefined
        ? { sessionToken: input.relayS3Creds.sessionToken }
        : {}),
      originUpdatedAtMs: nowMs,
    });
  }

  return items as ReadonlyArray<ExtractedCredentialItem>;
});

export function isEncryptedCredentialEnvelope(
  value: unknown,
): value is EncryptedCredentialEnvelope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.v === 1 &&
    typeof record.senderMemberId === "string" &&
    typeof record.rosterHash === "string" &&
    typeof record.ivB64 === "string" &&
    typeof record.ctB64 === "string" &&
    typeof record.tagB64 === "string" &&
    Array.isArray(record.wraps)
  );
}

function parseSlotMeta(raw: unknown): SettingsSecretSlotMeta | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  switch (r.kind) {
    case "provider-config":
      if (
        typeof r.instanceId === "string" &&
        typeof r.driver === "string" &&
        typeof r.field === "string" &&
        (r.serverHost === undefined || typeof r.serverHost === "string")
      ) {
        return r as SettingsSecretSlotMeta;
      }
      return undefined;
    case "provider-env":
      if (typeof r.instanceId === "string" && typeof r.variableName === "string") {
        return r as SettingsSecretSlotMeta;
      }
      return undefined;
    case "voice-cloud":
      if (
        r.provider === "openai" ||
        r.provider === "xai" ||
        r.provider === "openrouter" ||
        r.provider === "elevenlabs"
      ) {
        return r as SettingsSecretSlotMeta;
      }
      return undefined;
    case "source-control":
      if (
        typeof r.hostKind === "string" &&
        typeof r.field === "string" &&
        (r.serverHost === undefined || typeof r.serverHost === "string")
      ) {
        return r as SettingsSecretSlotMeta;
      }
      return undefined;
    case "text-generator":
    case "usage-limit-source":
    case "device-host":
    case "farm-device-host":
      if (typeof r.id === "string") {
        return r as SettingsSecretSlotMeta;
      }
      return undefined;
    default:
      return undefined;
  }
}

export function parseSyncedCredentialPayload(
  plaintext: Uint8Array,
): SyncedCredentialPayload | null {
  try {
    const parsed: unknown = JSON.parse(UTF8_DECODER.decode(plaintext));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const originUpdatedAtMs =
      typeof record.originUpdatedAtMs === "number" && Number.isFinite(record.originUpdatedAtMs)
        ? record.originUpdatedAtMs
        : undefined;
    switch (record.kind) {
      case "settings-secret":
        if (
          typeof record.secretName === "string" &&
          typeof record.value === "string" &&
          typeof record.destination === "string"
        ) {
          const slot = parseSlotMeta(record.slot);
          return {
            kind: "settings-secret",
            secretName: record.secretName,
            value: record.value,
            destination: record.destination,
            ...(slot !== undefined ? { slot } : {}),
            ...(originUpdatedAtMs !== undefined ? { originUpdatedAtMs } : {}),
          };
        }
        return null;
      case "mcp-env-secret":
        if (
          typeof record.serverName === "string" &&
          (record.variableKind === "env" ||
            record.variableKind === "header" ||
            record.variableKind === "oauth") &&
          typeof record.variableName === "string" &&
          typeof record.value === "string" &&
          typeof record.destination === "string"
        ) {
          return {
            kind: "mcp-env-secret",
            serverName: record.serverName,
            variableKind: record.variableKind,
            variableName: record.variableName,
            value: record.value,
            destination: record.destination,
            ...(originUpdatedAtMs !== undefined ? { originUpdatedAtMs } : {}),
          };
        }
        return null;
      case "mcp-oauth":
        if (
          typeof record.serverName === "string" &&
          typeof record.url === "string" &&
          typeof record.destination === "string" &&
          typeof record.tokenJson === "string"
        ) {
          return {
            kind: "mcp-oauth",
            serverName: record.serverName,
            url: record.url,
            destination: record.destination,
            tokenJson: record.tokenJson,
            ...(originUpdatedAtMs !== undefined ? { originUpdatedAtMs } : {}),
          };
        }
        return null;
      case "provider-auth-store":
        if (
          typeof record.driverKey === "string" &&
          typeof record.instanceId === "string" &&
          typeof record.destination === "string" &&
          typeof record.valueB64 === "string"
        ) {
          return {
            kind: "provider-auth-store",
            driverKey: record.driverKey,
            instanceId: record.instanceId,
            destination: record.destination,
            valueB64: record.valueB64,
            ...(originUpdatedAtMs !== undefined ? { originUpdatedAtMs } : {}),
          };
        }
        return null;
      case "provider-auth-files":
        if (
          record.driver === "antigravity" &&
          typeof record.instanceId === "string" &&
          typeof record.destination === "string" &&
          record.files !== null &&
          typeof record.files === "object" &&
          !Array.isArray(record.files)
        ) {
          return {
            kind: "provider-auth-files",
            driver: "antigravity",
            instanceId: record.instanceId,
            destination: record.destination,
            files: record.files as Readonly<Record<string, string>>,
            ...(originUpdatedAtMs !== undefined ? { originUpdatedAtMs } : {}),
          };
        }
        return null;
      case "relay-s3-creds":
        if (
          typeof record.destination === "string" &&
          typeof record.accessKeyId === "string" &&
          typeof record.secretAccessKey === "string"
        ) {
          return {
            kind: "relay-s3-creds",
            destination: record.destination,
            accessKeyId: record.accessKeyId,
            secretAccessKey: record.secretAccessKey,
            ...(typeof record.sessionToken === "string"
              ? { sessionToken: record.sessionToken }
              : {}),
            ...(originUpdatedAtMs !== undefined ? { originUpdatedAtMs } : {}),
          };
        }
        return null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function encodeSyncedCredentialPayload(payload: SyncedCredentialPayload): Uint8Array {
  return UTF8_ENCODER.encode(canonicalizeJson(payload));
}

function updateMcpVariableSecretValue(
  serverConfig: McpServerConfig,
  variableKind: "env" | "header" | "oauth",
  variableName: string,
  value: string,
): { readonly next: McpServerConfig; readonly changed: boolean } {
  const transport = serverConfig.transport;
  if (variableKind === "env" && transport.type === "stdio") {
    let changed = false;
    const nextEnv: Array<McpServerVariable> = transport.env.map((variable) => {
      if (variable.name !== variableName || variable.secret !== undefined) return variable;
      if (variable.value === value && variable.sensitive && !variable.valueRedacted) {
        return variable;
      }
      changed = true;
      return { name: variable.name, value, sensitive: true };
    });
    return changed
      ? { next: { ...serverConfig, transport: { ...transport, env: nextEnv } }, changed: true }
      : { next: serverConfig, changed: false };
  }
  if (variableKind === "header" && transport.type === "http") {
    let changed = false;
    const nextHeaders: Array<McpServerVariable> = transport.headers.map((variable) => {
      if (variable.name !== variableName || variable.secret !== undefined) return variable;
      if (variable.value === value && variable.sensitive && !variable.valueRedacted) {
        return variable;
      }
      changed = true;
      return { name: variable.name, value, sensitive: true };
    });
    return changed
      ? {
          next: { ...serverConfig, transport: { ...transport, headers: nextHeaders } },
          changed: true,
        }
      : { next: serverConfig, changed: false };
  }
  if (variableKind === "oauth" && transport.type === "http" && transport.oauth !== undefined) {
    const existing = transport.oauth.clientSecret;
    if (existing !== undefined && existing.secret !== undefined) {
      return { next: serverConfig, changed: false };
    }
    if (
      existing !== undefined &&
      existing.value === value &&
      existing.sensitive &&
      !existing.valueRedacted
    ) {
      return { next: serverConfig, changed: false };
    }
    const nextOAuth: McpServerOAuth = {
      ...transport.oauth,
      clientSecret: { value, sensitive: true },
    };
    return {
      next: { ...serverConfig, transport: { ...transport, oauth: nextOAuth } },
      changed: true,
    };
  }
  return { next: serverConfig, changed: false };
}

function destinationMatchesStrict(incoming: string, local: string): boolean {
  return incoming.length > 0 && local.length > 0 && incoming === local;
}

function containerKeyForSettingsSecret(
  secretName: string,
  slot: SettingsSecretSlotMeta | undefined,
): keyof ServerSettings | null {
  if (slot !== undefined) {
    switch (slot.kind) {
      case "provider-config":
      case "provider-env":
        return "providerInstances";
      case "voice-cloud":
        return "cloudSpeechCredentials";
      case "source-control":
        return "sourceControlHosts";
      case "text-generator":
        return "textGenerators";
      case "usage-limit-source":
        return "usageLimitSources";
      case "device-host":
        return "easDeviceHosts";
      case "farm-device-host":
        return "farmDeviceHosts";
    }
  }
  if (secretName.startsWith("provider-env-") || secretName.startsWith("provider-config-")) {
    return "providerInstances";
  }
  if (secretName.startsWith("source-control-")) return "sourceControlHosts";
  if (secretName.startsWith("voice-cloud-")) return "cloudSpeechCredentials";
  if (secretName.startsWith("text-generator-")) return "textGenerators";
  if (secretName.startsWith("usage-limit-source-")) return "usageLimitSources";
  if (secretName.startsWith("device-host-")) return "easDeviceHosts";
  if (secretName.startsWith("farm-device-host-")) return "farmDeviceHosts";
  return null;
}

/**
 * Materializes decrypted E2EE synced credentials into local ServerSettings, ServerSecretStore,
 * and file-backed provider token storage, verifying strict destination bindings, Class B approvals,
 * and machine overrides to prevent redirect leaks and clobbering.
 */
export const materializeSyncedCredentials = Effect.fn("ProfileSync.materializeSyncedCredentials")(
  function* (input: {
    readonly credentials: ReadonlyArray<SyncedCredentialPayload>;
    readonly currentSettings: ServerSettings | null;
    readonly applyServerSettings?: (
      nextSettings: ServerSettings,
      patch: ServerSettingsPatch,
    ) => Effect.Effect<void, ProfileSyncError>;
    readonly secretStore: ServerSecretStore.ServerSecretStore["Service"] | undefined;
    readonly stateDir: string | undefined;
    readonly relayS3Target?: RelayS3TargetInfo | null;
    readonly pendingClassBTargets?: ReadonlySet<string>;
    readonly machineOverrideKeys?: ReadonlySet<string>;
    readonly onRelayS3Creds?: (creds: {
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
    }) => Effect.Effect<void>;
  }) {
    let appliedCount = 0;
    const settledIndexes = new Set<number>();
    const pendingClassB = input.pendingClassBTargets ?? new Set<string>();
    const overrides = input.machineOverrideKeys ?? new Set<string>();

    const isBlockedByApprovalOrOverride = (cred: SyncedCredentialPayload): boolean => {
      if (credentialOwningClassBTargets(cred).some((target) => pendingClassB.has(target))) {
        return true;
      }
      if (credentialOverrideKeys(cred).some((target) => overrides.has(target))) {
        return true;
      }
      return false;
    };

    const settingsSecretsByName = new Map<
      string,
      {
        readonly index: number;
        readonly value: string;
        readonly destination: string;
        readonly slot?: SettingsSecretSlotMeta;
      }
    >();
    const mcpEnvUpdates: Array<{
      readonly index: number;
      readonly cred: Extract<SyncedCredentialPayload, { kind: "mcp-env-secret" }>;
    }> = [];

    for (let index = 0; index < input.credentials.length; index += 1) {
      const cred = input.credentials[index]!;
      if (isBlockedByApprovalOrOverride(cred)) {
        continue;
      }
      switch (cred.kind) {
        case "settings-secret": {
          settingsSecretsByName.set(cred.secretName, {
            index,
            value: cred.value,
            destination: cred.destination,
            ...(cred.slot !== undefined ? { slot: cred.slot } : {}),
          });
          break;
        }
        case "mcp-env-secret": {
          mcpEnvUpdates.push({ index, cred });
          break;
        }
        case "mcp-oauth": {
          if (input.secretStore === undefined || input.currentSettings === null) break;
          const server = input.currentSettings.mcpServers[cred.serverName];
          if (server === undefined || server.transport.type !== "http") break;
          const localDest = mcpDestinationFingerprint(server, "oauth");
          if (
            !destinationMatchesStrict(cred.destination, localDest) ||
            normalizeUrlDestination(server.transport.url) !== normalizeUrlDestination(cred.url)
          ) {
            break;
          }
          const secretKey = mcpClientOAuthSecretName(cred.serverName, server.transport.url);
          const existing = yield* input.secretStore.get(secretKey).pipe(
            Effect.map(Option.getOrNull),
            Effect.orElseSucceed(() => null),
          );
          const nextBytes = UTF8_ENCODER.encode(cred.tokenJson);
          // Avoid clobbering an existing local rotating OAuth grant unless the incoming value is strictly newer.
          if (existing !== null && existing.byteLength > 0) {
            if (
              existing.byteLength === nextBytes.byteLength &&
              Buffer.compare(existing, nextBytes) === 0
            ) {
              settledIndexes.add(index);
              break;
            }
            const localMtime = secretFileMtimeMs(input.secretStore, secretKey);
            if (
              cred.originUpdatedAtMs === undefined ||
              localMtime === null ||
              cred.originUpdatedAtMs <= localMtime
            ) {
              settledIndexes.add(index);
              break;
            }
          }
          const writeRes = yield* Effect.result(input.secretStore.set(secretKey, nextBytes));
          if (writeRes._tag === "Success") {
            appliedCount += 1;
            settledIndexes.add(index);
          }
          break;
        }
        case "provider-auth-store": {
          if (input.secretStore === undefined || input.currentSettings === null) break;
          const instance =
            input.currentSettings.providerInstances[cred.instanceId as ProviderInstanceId];
          if (instance === undefined) break;
          const localDest = providerDestinationFingerprint(instance);
          if (!destinationMatchesStrict(cred.destination, localDest)) break;
          const rawBytes = tryBase64ToBytes(cred.valueB64);
          if (rawBytes === null) break;
          const secretKey = providerAuthStoreSecretName(cred.driverKey, cred.instanceId);
          const existing = yield* input.secretStore.get(secretKey).pipe(
            Effect.map(Option.getOrNull),
            Effect.orElseSucceed(() => null),
          );
          if (existing !== null && existing.byteLength > 0) {
            if (
              existing.byteLength === rawBytes.byteLength &&
              Buffer.compare(existing, rawBytes) === 0
            ) {
              settledIndexes.add(index);
              break;
            }
            // Don't silently overwrite an active local OAuth session on join / stale re-wrap.
            const localMtime = secretFileMtimeMs(input.secretStore, secretKey);
            if (
              cred.originUpdatedAtMs === undefined ||
              localMtime === null ||
              cred.originUpdatedAtMs <= localMtime
            ) {
              settledIndexes.add(index);
              break;
            }
          }
          const writeRes = yield* Effect.result(input.secretStore.set(secretKey, rawBytes));
          if (writeRes._tag === "Success") {
            appliedCount += 1;
            settledIndexes.add(index);
          }
          break;
        }
        case "provider-auth-files": {
          if (input.stateDir === undefined || input.currentSettings === null) break;
          const instance =
            input.currentSettings.providerInstances[cred.instanceId as ProviderInstanceId];
          if (instance === undefined || instance.driver !== "antigravity") break;
          const localDest = providerDestinationFingerprint(instance);
          if (!destinationMatchesStrict(cred.destination, localDest)) break;
          const existingFiles = readAntigravityTokenFiles(input.stateDir, cred.instanceId);
          if (
            existingFiles !== null &&
            cred.originUpdatedAtMs !== undefined &&
            existingFiles.maxMtimeMs > 0 &&
            cred.originUpdatedAtMs <= existingFiles.maxMtimeMs
          ) {
            settledIndexes.add(index);
            break;
          }
          const hostPlatform = yield* HostProcess.Platform;
          const writeRes = yield* Effect.result(
            Effect.try({
              try: () =>
                writeAntigravityTokenFiles(
                  input.stateDir!,
                  cred.instanceId,
                  cred.files,
                  hostPlatform,
                ),
              catch: () => "write_failed" as const,
            }),
          );
          if (writeRes._tag === "Success") {
            if (writeRes.success) {
              appliedCount += 1;
            }
            settledIndexes.add(index);
          }
          break;
        }
        case "relay-s3-creds": {
          const localDest = relayS3DestinationFingerprint(input.relayS3Target);
          if (!destinationMatchesStrict(cred.destination, localDest)) break;
          if (input.onRelayS3Creds !== undefined) {
            const writeRes = yield* Effect.result(
              input.onRelayS3Creds({
                accessKeyId: cred.accessKeyId,
                secretAccessKey: cred.secretAccessKey,
                ...(cred.sessionToken !== undefined ? { sessionToken: cred.sessionToken } : {}),
              }),
            );
            if (writeRes._tag === "Success") {
              appliedCount += 1;
              settledIndexes.add(index);
            }
          }
          break;
        }
      }
    }

    // Apply settings-backed secrets and MCP static secrets atomically through ServerSettingsService.
    // Defer settling indexes until applyServerSettings succeeds so transient errors retry cleanly.
    if (
      input.currentSettings !== null &&
      input.applyServerSettings !== undefined &&
      (settingsSecretsByName.size > 0 || mcpEnvUpdates.length > 0)
    ) {
      let nextSettings = input.currentSettings;
      const mutatedContainers = new Set<keyof ServerSettings>();
      const pendingSettledAfterSettingsWrite = new Set<number>();
      let batchAppliedDelta = 0;

      if (settingsSecretsByName.size > 0) {
        const currentSettingsSnapshot = nextSettings;
        const matchedSecretNames = new Set<string>();
        const mapped = mapSettingsSecrets(currentSettingsSnapshot, (secret) => {
          const incoming = settingsSecretsByName.get(secret.secretName);
          if (incoming === undefined) {
            return { value: secret.value, redacted: secret.redacted };
          }
          const localDest = settingsSecretDestination(
            currentSettingsSnapshot,
            secret.secretName,
            incoming.slot,
          );
          if (!destinationMatchesStrict(incoming.destination, localDest)) {
            return { value: secret.value, redacted: secret.redacted };
          }
          matchedSecretNames.add(secret.secretName);
          if (!secret.redacted && secret.value === incoming.value) {
            settledIndexes.add(incoming.index);
            return { value: secret.value, redacted: false };
          }
          const container = containerKeyForSettingsSecret(secret.secretName, incoming.slot);
          if (container !== null) {
            mutatedContainers.add(container);
          }
          pendingSettledAfterSettingsWrite.add(incoming.index);
          batchAppliedDelta += 1;
          return { value: incoming.value, redacted: false };
        });

        // Handle structured slots where the receiver doesn't yet have the secret field populated
        // (e.g., fresh join before a provider-config / voice-cloud / source-control field exists).
        const nextProviderInstances: Record<string, ProviderInstanceConfig> = {
          ...mapped.providerInstances,
        };
        const nextSourceControl: Record<string, Record<string, unknown>> = {
          ...(mapped.sourceControlHosts as Record<string, Record<string, unknown>>),
        };
        const nextCloudSpeech: Record<string, unknown> = { ...mapped.cloudSpeechCredentials };

        for (const [secretName, incoming] of settingsSecretsByName) {
          if (matchedSecretNames.has(secretName)) continue;
          const slot = incoming.slot;
          if (slot === undefined) continue;

          if (slot.kind === "provider-config") {
            const instance = nextProviderInstances[slot.instanceId];
            if (instance === undefined || instance.driver !== slot.driver) continue;
            const localDest = providerDestinationFingerprint(instance);
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            const cfg =
              instance.config !== null && typeof instance.config === "object"
                ? { ...(instance.config as Record<string, unknown>) }
                : {};
            if (slot.serverHost === undefined) {
              if (isSecretReference(cfg[slot.field])) {
                settledIndexes.add(incoming.index);
              } else if (cfg[slot.field] === incoming.value) {
                settledIndexes.add(incoming.index);
              } else {
                cfg[slot.field] = incoming.value;
                nextProviderInstances[slot.instanceId] = { ...instance, config: cfg };
                mutatedContainers.add("providerInstances");
                pendingSettledAfterSettingsWrite.add(incoming.index);
                batchAppliedDelta += 1;
              }
            } else {
              const existingMap =
                cfg[slot.field] !== null &&
                typeof cfg[slot.field] === "object" &&
                !Array.isArray(cfg[slot.field]) &&
                !isSecretReference(cfg[slot.field])
                  ? { ...(cfg[slot.field] as Record<string, unknown>) }
                  : {};
              if (isSecretReference(existingMap[slot.serverHost])) {
                settledIndexes.add(incoming.index);
              } else if (existingMap[slot.serverHost] === incoming.value) {
                settledIndexes.add(incoming.index);
              } else {
                existingMap[slot.serverHost] = incoming.value;
                cfg[slot.field] = existingMap;
                nextProviderInstances[slot.instanceId] = { ...instance, config: cfg };
                mutatedContainers.add("providerInstances");
                pendingSettledAfterSettingsWrite.add(incoming.index);
                batchAppliedDelta += 1;
              }
            }
          } else if (slot.kind === "voice-cloud") {
            const localDest = `voice:${slot.provider}`;
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            if (
              isSecretReference(nextCloudSpeech[slot.provider]) ||
              nextCloudSpeech[slot.provider] === incoming.value
            ) {
              settledIndexes.add(incoming.index);
            } else {
              nextCloudSpeech[slot.provider] = incoming.value;
              mutatedContainers.add("cloudSpeechCredentials");
              pendingSettledAfterSettingsWrite.add(incoming.index);
              batchAppliedDelta += 1;
            }
          } else if (slot.kind === "source-control") {
            const existingHost = nextSourceControl[slot.hostKind];
            if (existingHost === undefined) continue;
            const localDest = `source-control:${slot.hostKind}:${slot.field}:${slot.serverHost ?? ""}`;
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            const existingHostConfig = { ...existingHost };
            if (slot.serverHost === undefined) {
              if (
                isSecretReference(existingHostConfig[slot.field]) ||
                existingHostConfig[slot.field] === incoming.value
              ) {
                settledIndexes.add(incoming.index);
              } else {
                existingHostConfig[slot.field] = incoming.value;
                nextSourceControl[slot.hostKind] = existingHostConfig;
                mutatedContainers.add("sourceControlHosts");
                pendingSettledAfterSettingsWrite.add(incoming.index);
                batchAppliedDelta += 1;
              }
            } else {
              const existingMap =
                existingHostConfig[slot.field] !== null &&
                typeof existingHostConfig[slot.field] === "object" &&
                !Array.isArray(existingHostConfig[slot.field]) &&
                !isSecretReference(existingHostConfig[slot.field])
                  ? { ...(existingHostConfig[slot.field] as Record<string, unknown>) }
                  : {};
              if (
                isSecretReference(existingMap[slot.serverHost]) ||
                existingMap[slot.serverHost] === incoming.value
              ) {
                settledIndexes.add(incoming.index);
              } else {
                existingMap[slot.serverHost] = incoming.value;
                existingHostConfig[slot.field] = existingMap;
                nextSourceControl[slot.hostKind] = existingHostConfig;
                mutatedContainers.add("sourceControlHosts");
                pendingSettledAfterSettingsWrite.add(incoming.index);
                batchAppliedDelta += 1;
              }
            }
          }
        }

        if (mutatedContainers.size > 0) {
          nextSettings = {
            ...currentSettingsSnapshot,
            ...(mutatedContainers.has("providerInstances")
              ? {
                  providerInstances: nextProviderInstances as ServerSettings["providerInstances"],
                }
              : {}),
            ...(mutatedContainers.has("sourceControlHosts")
              ? { sourceControlHosts: nextSourceControl as ServerSettings["sourceControlHosts"] }
              : {}),
            ...(mutatedContainers.has("cloudSpeechCredentials")
              ? {
                  cloudSpeechCredentials:
                    nextCloudSpeech as ServerSettings["cloudSpeechCredentials"],
                }
              : {}),
            ...(mutatedContainers.has("textGenerators")
              ? { textGenerators: mapped.textGenerators }
              : {}),
            ...(mutatedContainers.has("usageLimitSources")
              ? { usageLimitSources: mapped.usageLimitSources }
              : {}),
            ...(mutatedContainers.has("easDeviceHosts")
              ? { easDeviceHosts: mapped.easDeviceHosts }
              : {}),
            ...(mutatedContainers.has("farmDeviceHosts")
              ? { farmDeviceHosts: mapped.farmDeviceHosts }
              : {}),
          };
        }
      }

      if (mcpEnvUpdates.length > 0) {
        const nextMcp: Record<string, McpServerConfig> = { ...nextSettings.mcpServers };
        let mcpMutated = false;
        for (const { index, cred: update } of mcpEnvUpdates) {
          const existing = nextMcp[update.serverName];
          if (existing === undefined) continue;
          const localDest = mcpDestinationFingerprint(existing, update.variableKind);
          if (!destinationMatchesStrict(update.destination, localDest)) {
            continue;
          }
          const updated = updateMcpVariableSecretValue(
            existing,
            update.variableKind,
            update.variableName,
            update.value,
          );
          if (updated.changed) {
            nextMcp[update.serverName] = updated.next;
            mcpMutated = true;
            pendingSettledAfterSettingsWrite.add(index);
            batchAppliedDelta += 1;
          } else {
            settledIndexes.add(index);
          }
        }
        if (mcpMutated) {
          nextSettings = { ...nextSettings, mcpServers: nextMcp as ServerSettings["mcpServers"] };
          mutatedContainers.add("mcpServers");
        }
      }

      if (mutatedContainers.size > 0) {
        const patch: Record<string, unknown> = {};
        for (const container of mutatedContainers) {
          patch[container] = nextSettings[container];
        }
        const applyRes = yield* Effect.result(
          input.applyServerSettings(nextSettings, patch as ServerSettingsPatch),
        );
        if (applyRes._tag === "Success") {
          appliedCount += batchAppliedDelta;
          for (const idx of pendingSettledAfterSettingsWrite) {
            settledIndexes.add(idx);
          }
        }
      }
    }

    return { appliedCount, settledIndexes };
  },
);
