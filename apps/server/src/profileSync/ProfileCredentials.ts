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
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  isProviderEnvDestinationVariable,
  mapSettingsSecrets,
  SECRET_REDACTED,
} from "../settingsSecrets.ts";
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

const ANTIGRAVITY_SYNC_TOKEN_FILES = [
  "acp_token.json",
  "antigravity-oauth-token",
  "installation_id",
] as const;

const PROVIDER_CREDENTIAL_STORE_DRIVERS: ReadonlyArray<{
  readonly driver: string;
  readonly storeKeys: ReadonlyArray<string>;
}> = [
  { driver: "codex", storeKeys: ["codex-chatgpt", "codex-chatgpt-registration"] },
  { driver: "cursor", storeKeys: ["cursor"] },
];

export type SyncedCredentialPayload =
  | {
      readonly kind: "settings-secret";
      readonly secretName: string;
      readonly value: string;
      readonly destination: string;
    }
  | {
      readonly kind: "mcp-env-secret";
      readonly serverName: string;
      readonly variableKind: "env" | "header" | "oauth";
      readonly variableName: string;
      readonly value: string;
      readonly destination: string;
    }
  | {
      readonly kind: "mcp-oauth";
      readonly serverName: string;
      readonly url: string;
      readonly tokenJson: string;
    }
  | {
      readonly kind: "provider-auth-store";
      readonly driverKey: string;
      readonly instanceId: string;
      readonly valueB64: string;
    }
  | {
      readonly kind: "provider-auth-files";
      readonly driver: "antigravity";
      readonly instanceId: string;
      readonly files: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "relay-s3-creds";
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
    };

export interface ExtractedCredentialItem {
  readonly key: string;
  readonly payload: SyncedCredentialPayload;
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
    .filter(
      (entry) =>
        isProviderEnvDestinationVariable(entry.name) &&
        typeof entry.value === "string" &&
        entry.value.trim().length > 0,
    )
    .map((entry) => `${entry.name.toUpperCase()}=${normalizeUrlDestination(entry.value)}`)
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
    return `stdio:${transport.command}`;
  }
  if (variableKind === "oauth") {
    return [
      `http:${normalizeUrlDestination(transport.url)}`,
      `issuer:${normalizeUrlDestination(transport.oauth?.issuer)}`,
      `token:${normalizeUrlDestination(transport.oauth?.tokenEndpoint)}`,
    ].join("|");
  }
  return `http:${normalizeUrlDestination(transport.url)}`;
}

function settingsSecretDestination(settings: ServerSettings, secretName: string): string {
  if (secretName.startsWith("provider-env-") || secretName.startsWith("provider-config-")) {
    for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
      const encodedId = b64url(instanceId);
      if (
        secretName.startsWith(`provider-env-${encodedId}-`) ||
        secretName.startsWith(`provider-config-${encodedId}-`)
      ) {
        return providerDestinationFingerprint(instance);
      }
    }
    return "";
  }
  if (secretName.startsWith("text-generator-")) {
    for (const [id, gen] of Object.entries(settings.textGenerators)) {
      if (secretName.startsWith(`text-generator-${b64url(id)}-`)) {
        return `text-generator:${gen.kind}:${normalizeUrlDestination(gen.baseUrl)}`;
      }
    }
    return "";
  }
  if (secretName.startsWith("usage-limit-source-")) {
    for (const [id, source] of Object.entries(settings.usageLimitSources)) {
      const prefix = `usage-limit-source-${b64url(id)}`;
      if (secretName === prefix || secretName.startsWith(`${prefix}-`)) {
        const record = source as Record<string, unknown>;
        return `usage:${normalizeUrlDestination(record.baseUrl ?? record.url ?? record.endpoint)}`;
      }
    }
    return "";
  }
  if (secretName.startsWith("device-host-")) {
    for (const host of settings.easDeviceHosts) {
      if (secretName.startsWith(`device-host-${b64url(host.id)}-`)) {
        return `eas:${host.id}`;
      }
    }
    return "";
  }
  if (secretName.startsWith("farm-device-host-")) {
    for (const host of settings.farmDeviceHosts) {
      if (secretName.startsWith(`farm-device-host-${b64url(host.id)}-`)) {
        return `farm:${normalizeUrlDestination(host.hubUrl)}`;
      }
    }
    return "";
  }
  if (secretName.startsWith("voice-cloud-")) {
    return `voice:${secretName}`;
  }
  if (secretName.startsWith("source-control-")) {
    return `source-control:${secretName}`;
  }
  return secretName;
}

function readAntigravityTokenFiles(
  stateDir: string,
  instanceId: string,
): Readonly<Record<string, string>> | null {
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
  for (const fileName of ANTIGRAVITY_SYNC_TOKEN_FILES) {
    const filePath = NodePath.join(acpDir, fileName);
    try {
      const stat = NodeFS.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > 256 * 1024) {
        continue;
      }
      const bytes = NodeFS.readFileSync(filePath);
      files[fileName] = bytesToBase64(Uint8Array.from(bytes));
      if (fileName === "acp_token.json" || fileName === "antigravity-oauth-token") {
        hasTokenFile = true;
      }
    } catch {
      // Missing or unreadable token file; skip.
    }
  }
  return hasTokenFile ? files : null;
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
      try {
        return Uint8Array.from(NodeFS.readFileSync(targetPath));
      } catch {
        return null;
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
    NodeFS.writeFileSync(tmpPath, decoded, { mode: 0o600 });
    if (platform !== "win32") {
      try {
        NodeFS.chmodSync(tmpPath, 0o600);
      } catch {
        // Best-effort permissions.
      }
    }
    NodeFS.renameSync(tmpPath, targetPath);
    wroteAny = true;
  }
  return wroteAny;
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
  readonly relayS3Creds?: {
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly sessionToken?: string;
  } | null;
}) {
  const items: Array<ExtractedCredentialItem> = [];
  const seenKeys = new Set<string>();
  const pushItem = (key: string, payload: SyncedCredentialPayload) => {
    if (seenKeys.has(key)) return;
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

  // 1. Settings-backed secrets (provider config, provider sensitive env, source control tokens & signIns,
  //    cloud speech, text generators, usage limit sources, EAS/farm device hosts).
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
    const destination = settingsSecretDestination(input.settings, slot.secretName);
    pushItem(`settings-secret/${slot.secretName}`, {
      kind: "settings-secret",
      secretName: slot.secretName,
      value: rawValue,
      destination,
    });
  }

  // 2. Environment-level MCP server static secrets (stdio env, http headers, oauth clientSecret)
  //    and HTTP MCP OAuth grants (McpClientOAuth).
  for (const [serverName, config] of Object.entries(input.settings.mcpServers)) {
    const transport = config.transport;
    if (transport.type === "stdio") {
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
          destination: mcpDestinationFingerprint(config, "env"),
        });
      }
    } else if (transport.type === "http") {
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
          destination: mcpDestinationFingerprint(config, "header"),
        });
      }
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
            destination: mcpDestinationFingerprint(config, "oauth"),
          });
        }
      }

      // Live MCP OAuth grant (access + refresh tokens)
      const oauthKey = mcpClientOAuthSecretName(serverName, transport.url);
      const tokenJson = yield* readSecretText(oauthKey);
      if (tokenJson !== null && tokenJson.length > 0) {
        pushItem(`mcp-oauth/${b64url(serverName)}/${sha256Hex(transport.url).slice(0, 16)}`, {
          kind: "mcp-oauth",
          serverName,
          url: transport.url,
          tokenJson,
        });
      }
    }
  }

  // 3. Provider runtime OAuth / auth store credentials (Antigravity file tokens, Codex ChatGPT, Cursor)
  for (const [instanceId, instance] of Object.entries(input.settings.providerInstances)) {
    if (instance.driver === "antigravity" && input.stateDir !== undefined) {
      const files = readAntigravityTokenFiles(input.stateDir, instanceId);
      if (files !== null) {
        pushItem(`provider-auth-files/antigravity/${b64url(instanceId)}`, {
          kind: "provider-auth-files",
          driver: "antigravity",
          instanceId,
          files,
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
          pushItem(`provider-auth-store/${driverKey}/${b64url(instanceId)}`, {
            kind: "provider-auth-store",
            driverKey,
            instanceId,
            valueB64: bytesToBase64(rawBytes),
          });
        }
      }
    }
  }

  // 4. BYO S3 Relay credentials (synced peer-to-peer so joining machines don't re-enter S3 keys)
  if (
    input.relayS3Creds !== undefined &&
    input.relayS3Creds !== null &&
    input.relayS3Creds.accessKeyId.length > 0 &&
    input.relayS3Creds.secretAccessKey.length > 0
  ) {
    pushItem("relay/s3-creds", {
      kind: "relay-s3-creds",
      accessKeyId: input.relayS3Creds.accessKeyId,
      secretAccessKey: input.relayS3Creds.secretAccessKey,
      ...(input.relayS3Creds.sessionToken !== undefined
        ? { sessionToken: input.relayS3Creds.sessionToken }
        : {}),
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

export function parseSyncedCredentialPayload(
  plaintext: Uint8Array,
): SyncedCredentialPayload | null {
  try {
    const parsed: unknown = JSON.parse(UTF8_DECODER.decode(plaintext));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    switch (record.kind) {
      case "settings-secret":
        if (
          typeof record.secretName === "string" &&
          typeof record.value === "string" &&
          typeof record.destination === "string"
        ) {
          return record as SyncedCredentialPayload;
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
          return record as SyncedCredentialPayload;
        }
        return null;
      case "mcp-oauth":
        if (
          typeof record.serverName === "string" &&
          typeof record.url === "string" &&
          typeof record.tokenJson === "string"
        ) {
          return record as SyncedCredentialPayload;
        }
        return null;
      case "provider-auth-store":
        if (
          typeof record.driverKey === "string" &&
          typeof record.instanceId === "string" &&
          typeof record.valueB64 === "string"
        ) {
          return record as SyncedCredentialPayload;
        }
        return null;
      case "provider-auth-files":
        if (
          record.driver === "antigravity" &&
          typeof record.instanceId === "string" &&
          record.files !== null &&
          typeof record.files === "object" &&
          !Array.isArray(record.files)
        ) {
          return record as SyncedCredentialPayload;
        }
        return null;
      case "relay-s3-creds":
        if (typeof record.accessKeyId === "string" && typeof record.secretAccessKey === "string") {
          return record as SyncedCredentialPayload;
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

/**
 * Materializes decrypted E2EE synced credentials into local ServerSettings, ServerSecretStore,
 * and file-backed provider token storage, verifying destination bindings to prevent redirect leaks.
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
    readonly onRelayS3Creds?: (creds: {
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
    }) => Effect.Effect<void>;
  }) {
    let appliedCount = 0;
    const settledIndexes = new Set<number>();
    const settingsSecretsByName = new Map<
      string,
      { readonly index: number; readonly value: string; readonly destination: string }
    >();
    const mcpEnvUpdates: Array<{
      readonly index: number;
      readonly cred: Extract<SyncedCredentialPayload, { kind: "mcp-env-secret" }>;
    }> = [];

    for (let index = 0; index < input.credentials.length; index += 1) {
      const cred = input.credentials[index]!;
      switch (cred.kind) {
        case "settings-secret": {
          settingsSecretsByName.set(cred.secretName, {
            index,
            value: cred.value,
            destination: cred.destination,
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
          if (
            server === undefined ||
            server.transport.type !== "http" ||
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
          if (
            existing === null ||
            existing.byteLength !== nextBytes.byteLength ||
            Buffer.compare(existing, nextBytes) !== 0
          ) {
            yield* input.secretStore.set(secretKey, nextBytes).pipe(Effect.ignore);
            appliedCount += 1;
          }
          settledIndexes.add(index);
          break;
        }
        case "provider-auth-store": {
          if (input.secretStore === undefined || input.currentSettings === null) break;
          const instance =
            input.currentSettings.providerInstances[cred.instanceId as ProviderInstanceId];
          if (instance === undefined) break;
          const rawBytes = tryBase64ToBytes(cred.valueB64);
          if (rawBytes === null) break;
          const secretKey = providerAuthStoreSecretName(cred.driverKey, cred.instanceId);
          const existing = yield* input.secretStore.get(secretKey).pipe(
            Effect.map(Option.getOrNull),
            Effect.orElseSucceed(() => null),
          );
          if (
            existing === null ||
            existing.byteLength !== rawBytes.byteLength ||
            Buffer.compare(existing, rawBytes) !== 0
          ) {
            yield* input.secretStore.set(secretKey, rawBytes).pipe(Effect.ignore);
            appliedCount += 1;
          }
          settledIndexes.add(index);
          break;
        }
        case "provider-auth-files": {
          if (input.stateDir === undefined || input.currentSettings === null) break;
          const instance =
            input.currentSettings.providerInstances[cred.instanceId as ProviderInstanceId];
          if (instance === undefined || instance.driver !== "antigravity") break;
          const hostPlatform = yield* HostProcess.Platform;
          const wrote = yield* Effect.try({
            try: () =>
              writeAntigravityTokenFiles(
                input.stateDir!,
                cred.instanceId,
                cred.files,
                hostPlatform,
              ),
            catch: () => "write_failed" as const,
          }).pipe(Effect.orElseSucceed(() => false));
          if (wrote) {
            appliedCount += 1;
          }
          settledIndexes.add(index);
          break;
        }
        case "relay-s3-creds": {
          if (input.onRelayS3Creds !== undefined) {
            yield* input.onRelayS3Creds({
              accessKeyId: cred.accessKeyId,
              secretAccessKey: cred.secretAccessKey,
              ...(cred.sessionToken !== undefined ? { sessionToken: cred.sessionToken } : {}),
            });
            appliedCount += 1;
            settledIndexes.add(index);
          }
          break;
        }
      }
    }

    // Apply settings-backed secrets and MCP static secrets atomically through ServerSettingsService
    // so ServerSecretStore, settings.json redaction markers, and live client snapshots all stay in sync.
    if (
      input.currentSettings !== null &&
      input.applyServerSettings !== undefined &&
      (settingsSecretsByName.size > 0 || mcpEnvUpdates.length > 0)
    ) {
      let nextSettings = input.currentSettings;
      let settingsChanged = false;
      const patch: Record<string, unknown> = {};

      if (settingsSecretsByName.size > 0) {
        const currentSettingsSnapshot = nextSettings;
        const matchedSecretNames = new Set<string>();
        const mapped = mapSettingsSecrets(currentSettingsSnapshot, (secret) => {
          const incoming = settingsSecretsByName.get(secret.secretName);
          if (incoming === undefined) {
            return { value: secret.value, redacted: secret.redacted };
          }
          const localDest = settingsSecretDestination(currentSettingsSnapshot, secret.secretName);
          if (incoming.destination.length > 0 && localDest !== incoming.destination) {
            return { value: secret.value, redacted: secret.redacted };
          }
          matchedSecretNames.add(secret.secretName);
          settledIndexes.add(incoming.index);
          if (!secret.redacted && secret.value === incoming.value) {
            return { value: secret.value, redacted: false };
          }
          settingsChanged = true;
          appliedCount += 1;
          return { value: incoming.value, redacted: false };
        });

        // Also handle provider-config / sourceControlHosts / cloudSpeechCredentials where the
        // receiver doesn't have the key populated yet (e.g., fresh join before local entry exists).
        const nextProviderInstances: Record<string, ProviderInstanceConfig> = {
          ...mapped.providerInstances,
        };
        const nextSourceControl: Record<string, Record<string, unknown>> = {
          ...(mapped.sourceControlHosts as Record<string, Record<string, unknown>>),
        };
        const nextCloudSpeech: Record<string, unknown> = { ...mapped.cloudSpeechCredentials };
        let extraProviderMutated = false;
        let extraSourceControlMutated = false;
        let extraCloudSpeechMutated = false;

        for (const [secretName, incoming] of settingsSecretsByName) {
          if (matchedSecretNames.has(secretName)) continue;
          if (secretName.startsWith("provider-config-")) {
            const parts = secretName.slice("provider-config-".length).split("-");
            if (parts.length >= 3) {
              const instanceId = Buffer.from(parts[0]!, "base64url").toString("utf8");
              const driver = Buffer.from(parts[1]!, "base64url").toString("utf8");
              const field = Buffer.from(parts[2]!, "base64url").toString("utf8");
              const instance = nextProviderInstances[instanceId];
              if (instance !== undefined && instance.driver === driver && field.length > 0) {
                const localDest = providerDestinationFingerprint(instance);
                if (incoming.destination.length === 0 || localDest === incoming.destination) {
                  const cfg =
                    instance.config !== null && typeof instance.config === "object"
                      ? { ...(instance.config as Record<string, unknown>) }
                      : {};
                  if (!isSecretReference(cfg[field]) && cfg[field] !== incoming.value) {
                    cfg[field] = incoming.value;
                    nextProviderInstances[instanceId] = { ...instance, config: cfg };
                    extraProviderMutated = true;
                    settingsChanged = true;
                    appliedCount += 1;
                  }
                  settledIndexes.add(incoming.index);
                }
              }
            }
          } else if (secretName.startsWith("voice-cloud-")) {
            const providerKey = secretName.slice("voice-cloud-".length);
            if (
              providerKey === "openai" ||
              providerKey === "xai" ||
              providerKey === "openrouter" ||
              providerKey === "elevenlabs"
            ) {
              if (!isSecretReference(nextCloudSpeech[providerKey])) {
                nextCloudSpeech[providerKey] = incoming.value;
                extraCloudSpeechMutated = true;
                settingsChanged = true;
                appliedCount += 1;
              }
              settledIndexes.add(incoming.index);
            }
          } else if (secretName.startsWith("source-control-")) {
            const parts = secretName.slice("source-control-".length).split("-");
            if (parts.length >= 2) {
              const kind = Buffer.from(parts[0]!, "base64url").toString("utf8");
              const field = Buffer.from(parts[1]!, "base64url").toString("utf8");
              const host =
                parts.length >= 3
                  ? Buffer.from(parts.slice(2).join("-"), "base64url").toString("utf8")
                  : null;
              if (kind.length > 0 && field.length > 0) {
                const existingHostConfig = { ...nextSourceControl[kind] };
                if (host === null) {
                  if (!isSecretReference(existingHostConfig[field])) {
                    existingHostConfig[field] = incoming.value;
                    nextSourceControl[kind] = existingHostConfig;
                    extraSourceControlMutated = true;
                    settingsChanged = true;
                    appliedCount += 1;
                  }
                  settledIndexes.add(incoming.index);
                } else {
                  const existingMap =
                    existingHostConfig[field] !== null &&
                    typeof existingHostConfig[field] === "object" &&
                    !Array.isArray(existingHostConfig[field]) &&
                    !isSecretReference(existingHostConfig[field])
                      ? { ...(existingHostConfig[field] as Record<string, unknown>) }
                      : {};
                  if (!isSecretReference(existingMap[host])) {
                    existingMap[host] = incoming.value;
                    existingHostConfig[field] = existingMap;
                    nextSourceControl[kind] = existingHostConfig;
                    extraSourceControlMutated = true;
                    settingsChanged = true;
                    appliedCount += 1;
                  }
                  settledIndexes.add(incoming.index);
                }
              }
            }
          }
        }

        if (settingsChanged) {
          nextSettings = {
            ...mapped,
            ...(extraProviderMutated
              ? {
                  providerInstances: nextProviderInstances as ServerSettings["providerInstances"],
                }
              : {}),
            ...(extraSourceControlMutated
              ? { sourceControlHosts: nextSourceControl as ServerSettings["sourceControlHosts"] }
              : {}),
            ...(extraCloudSpeechMutated
              ? {
                  cloudSpeechCredentials:
                    nextCloudSpeech as ServerSettings["cloudSpeechCredentials"],
                }
              : {}),
          };
          if (nextSettings.providerInstances !== input.currentSettings.providerInstances) {
            patch.providerInstances = nextSettings.providerInstances;
          }
          if (nextSettings.sourceControlHosts !== input.currentSettings.sourceControlHosts) {
            patch.sourceControlHosts = nextSettings.sourceControlHosts;
          }
          if (
            nextSettings.cloudSpeechCredentials !== input.currentSettings.cloudSpeechCredentials
          ) {
            patch.cloudSpeechCredentials = nextSettings.cloudSpeechCredentials;
          }
          if (nextSettings.textGenerators !== input.currentSettings.textGenerators) {
            patch.textGenerators = nextSettings.textGenerators;
          }
          if (nextSettings.usageLimitSources !== input.currentSettings.usageLimitSources) {
            patch.usageLimitSources = nextSettings.usageLimitSources;
          }
          if (nextSettings.easDeviceHosts !== input.currentSettings.easDeviceHosts) {
            patch.easDeviceHosts = nextSettings.easDeviceHosts;
          }
          if (nextSettings.farmDeviceHosts !== input.currentSettings.farmDeviceHosts) {
            patch.farmDeviceHosts = nextSettings.farmDeviceHosts;
          }
        }
      }

      if (mcpEnvUpdates.length > 0) {
        const nextMcp: Record<string, McpServerConfig> = { ...nextSettings.mcpServers };
        let mcpMutated = false;
        for (const { index, cred: update } of mcpEnvUpdates) {
          const existing = nextMcp[update.serverName];
          if (existing === undefined) continue;
          const localDest = mcpDestinationFingerprint(existing, update.variableKind);
          if (update.destination.length > 0 && localDest !== update.destination) {
            continue;
          }
          settledIndexes.add(index);
          const updated = updateMcpVariableSecretValue(
            existing,
            update.variableKind,
            update.variableName,
            update.value,
          );
          if (updated.changed) {
            nextMcp[update.serverName] = updated.next;
            mcpMutated = true;
            settingsChanged = true;
            appliedCount += 1;
          }
        }
        if (mcpMutated) {
          nextSettings = { ...nextSettings, mcpServers: nextMcp as ServerSettings["mcpServers"] };
          patch.mcpServers = nextSettings.mcpServers;
        }
      }

      if (settingsChanged && Object.keys(patch).length > 0) {
        yield* input
          .applyServerSettings(nextSettings, patch as ServerSettingsPatch)
          .pipe(Effect.ignore);
      }
    }

    return { appliedCount, settledIndexes };
  },
);
