// oxlint-disable effecttsgo/node-builtin-import -- Credential sync reads/writes owner-only (0600) Antigravity token files and computes deterministic SHA-256 keys.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  type IssueTrackerAccountId,
  type IssueTrackerKind,
  type McpServerConfig,
  type McpServerOAuth,
  type McpServerProjectOverride,
  type McpServerVariable,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProfileSyncError,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  decodeIssueTrackerCredential,
  encodeIssueTrackerCredential,
  issueTrackerSecretName,
} from "../issue/IssueTrackerHostLive.ts";
import {
  EAS_DEVICE_HOST_SECRET_FIELDS,
  FARM_DEVICE_HOST_SECRET_FIELDS,
  isProviderEnvDestinationVariable,
  mapSettingsSecrets,
  PROVIDER_SECRET_FIELDS,
  SECRET_REDACTED,
  TEXT_GENERATOR_SECRET_FIELDS,
  USAGE_LIMIT_SECRET_FIELDS,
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
import { issueTrackerAccountKey } from "./ProfileProjector.ts";

export const CREDENTIAL_NAMESPACE = "credential";
export const PROFILE_CREDENTIAL_SYNC_KEY = "credential-sync";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

const OAUTH_EXPIRY_FIELD_NAMES = [
  "expiresAt",
  "expires_at",
  "expiry_date",
  "expiryDate",
  "expired_at",
  "expiredAt",
] as const;

function parseOAuthExpiryTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Distinguish epoch seconds (~1.7e9) from epoch milliseconds (~1.7e12).
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/**
 * Extracts a token expiry timestamp (ms since epoch) from a JSON-encoded OAuth grant or credential
 * payload, inspecting top-level fields, nested containers (`tokens`, `oauth`, `credentials`,
 * `token`, `claudeAiOauth`), and Codex ChatGPT `sessions` arrays.
 */
function extractOAuthExpiryMs(bytes: Uint8Array): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8_DECODER.decode(bytes));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const inspect = (obj: Record<string, unknown>): number | null => {
    for (const key of OAUTH_EXPIRY_FIELD_NAMES) {
      const value = parseOAuthExpiryTimestampMs(obj[key]);
      if (value !== null) return value;
    }
    return null;
  };
  const root = parsed as Record<string, unknown>;
  const direct = inspect(root);
  if (direct !== null) return direct;
  for (const nestedKey of ["tokens", "oauth", "credentials", "token", "claudeAiOauth"]) {
    const nested = root[nestedKey];
    if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
      const nestedExpiry = inspect(nested as Record<string, unknown>);
      if (nestedExpiry !== null) return nestedExpiry;
    }
  }
  if (Array.isArray(root.sessions)) {
    const activeClientId = typeof root.activeClientId === "string" ? root.activeClientId : null;
    if (activeClientId !== null) {
      for (const session of root.sessions) {
        if (
          session !== null &&
          typeof session === "object" &&
          !Array.isArray(session) &&
          (session as Record<string, unknown>).clientId === activeClientId
        ) {
          const activeExpiry = inspect(session as Record<string, unknown>);
          if (activeExpiry !== null) return activeExpiry;
        }
      }
    }
    let maxSessionExpiry: number | null = null;
    for (const session of root.sessions) {
      if (session !== null && typeof session === "object" && !Array.isArray(session)) {
        const expiry = inspect(session as Record<string, unknown>);
        if (expiry !== null && (maxSessionExpiry === null || expiry > maxSessionExpiry)) {
          maxSessionExpiry = expiry;
        }
      }
    }
    if (maxSessionExpiry !== null) return maxSessionExpiry;
  }
  return null;
}

/**
 * Decides whether a synced OAuth token replaces the local one: compares parsed expiry first,
 * then `originUpdatedAtMs` vs `localMtimeMs`, and never blindly clobbers live local tokens
 * when `localMtimeMs` is unavailable.
 */
export function isIncomingOAuthNewer(input: {
  readonly existingBytes: Uint8Array;
  readonly incomingBytes: Uint8Array;
  readonly originUpdatedAtMs: number | undefined;
  readonly localMtimeMs: number | null;
  readonly nowMs?: number;
}): boolean {
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const existingExpiry = extractOAuthExpiryMs(input.existingBytes);
  const incomingExpiry = extractOAuthExpiryMs(input.incomingBytes);
  if (existingExpiry !== null && incomingExpiry !== null && existingExpiry !== incomingExpiry) {
    return incomingExpiry > existingExpiry;
  }
  if (input.originUpdatedAtMs === undefined) {
    return false;
  }
  if (input.localMtimeMs !== null && input.localMtimeMs > 0) {
    return input.originUpdatedAtMs > input.localMtimeMs;
  }
  // Unknown local mtime (Keychain / non-file store): accept only when the existing token is
  // expired (and incoming isn't older) or when incoming supplies a valid future expiry against
  // an expiry-less local payload. Never clobber an active local session blindly.
  if (existingExpiry !== null && existingExpiry <= nowMs) {
    return incomingExpiry === null || incomingExpiry > existingExpiry;
  }
  if (existingExpiry === null && incomingExpiry !== null && incomingExpiry > nowMs) {
    return true;
  }
  return false;
}

function tryDecodeBase64UrlUtf8(encoded: string): string | null {
  if (encoded.length === 0 || !/^[A-Za-z0-9_-]+$/u.test(encoded)) return null;
  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    return b64url(decoded) === encoded ? decoded : null;
  } catch {
    return null;
  }
}

function resolveAllowedFieldFromSecretName(input: {
  readonly secretName: string;
  readonly prefix: string;
  readonly allowedFields: ReadonlyArray<string>;
  readonly bareField?: string;
  readonly allowServerHost?: boolean;
}): { readonly field: string; readonly serverHost: string | null } | null {
  if (input.bareField !== undefined && input.secretName === input.prefix) {
    return input.allowedFields.includes(input.bareField)
      ? { field: input.bareField, serverHost: null }
      : null;
  }
  const dashPrefix = `${input.prefix}-`;
  if (!input.secretName.startsWith(dashPrefix)) return null;
  const suffix = input.secretName.slice(dashPrefix.length);
  for (const field of input.allowedFields) {
    if (!isSafeRecordKey(field)) continue;
    const fieldB64 = b64url(field);
    if (suffix === fieldB64) {
      return { field, serverHost: null };
    }
    if (input.allowServerHost === true && suffix.startsWith(`${fieldB64}-`)) {
      const hostB64 = suffix.slice(fieldB64.length + 1);
      const serverHost = tryDecodeBase64UrlUtf8(hostB64);
      if (serverHost !== null && serverHost.length > 0 && isSafeRecordKey(serverHost)) {
        return { field, serverHost };
      }
    }
  }
  return null;
}

function applyFreshJoinFieldValue(
  existingObj: Record<string, unknown>,
  field: string,
  serverHost: string | null,
  incomingValue: string,
):
  | { readonly status: "settled" }
  | { readonly status: "updated"; readonly next: Record<string, unknown> } {
  if (serverHost === null) {
    if (existingObj[field] === incomingValue) {
      return { status: "settled" };
    }
    return { status: "updated", next: { ...existingObj, [field]: incomingValue } };
  }
  const existingMap =
    existingObj[field] !== null &&
    typeof existingObj[field] === "object" &&
    !Array.isArray(existingObj[field])
      ? { ...(existingObj[field] as Record<string, unknown>) }
      : {};
  if (existingMap[serverHost] === incomingValue) {
    return { status: "settled" };
  }
  existingMap[serverHost] = incomingValue;
  return { status: "updated", next: { ...existingObj, [field]: existingMap } };
}

// Exclude installation_id so each synced machine retains its own distinct device identity.
const ANTIGRAVITY_SYNC_TOKEN_FILES = ["acp_token.json", "antigravity-oauth-token"] as const;

/**
 * Source-control fields backed by single-use rotating OAuth refresh tokens (`ghr_`).
 * Kept in `SOURCE_CONTROL_HOST_SECRET_FIELDS` for local at-rest encryption, but strictly excluded
 * from cross-machine Profile Sync to prevent refresh-token reuse revocation storms.
 */
const PROFILE_SYNC_EXCLUDED_SC_SECRET_FIELDS: ReadonlySet<string> = new Set(["signIns"]);

/**
 * Provider auth store keys backed by single-use rotating OAuth refresh tokens (`refresh_token_reused`).
 * Excluded from multi-master sync and tombstoned if previously replicated.
 */
const PROFILE_SYNC_EXCLUDED_PROVIDER_AUTH_KEYS: ReadonlySet<string> = new Set([
  "codex-chatgpt",
  "codex-chatgpt-registration",
]);

const PROVIDER_CREDENTIAL_STORE_DRIVERS: ReadonlyArray<{
  readonly driver: string;
  readonly storeKeys: ReadonlyArray<string>;
}> = [{ driver: "cursor", storeKeys: ["cursor"] }];

export interface McpOAuthSyncMeta {
  readonly refresherMemberId: string;
  readonly epoch: number;
  readonly updatedAtMs: number;
}

export function isExcludedRotatingCredentialPayload(payload: SyncedCredentialPayload): boolean {
  if (
    payload.kind === "provider-auth-store" &&
    PROFILE_SYNC_EXCLUDED_PROVIDER_AUTH_KEYS.has(payload.driverKey)
  ) {
    return true;
  }
  if (
    payload.kind === "settings-secret" &&
    payload.slot?.kind === "source-control" &&
    PROFILE_SYNC_EXCLUDED_SC_SECRET_FIELDS.has(payload.slot.field)
  ) {
    return true;
  }
  return false;
}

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
      readonly originMemberId?: string;
    }
  | {
      readonly kind: "mcp-env-secret";
      readonly serverName: string;
      readonly variableKind: "env" | "header" | "oauth";
      readonly variableName: string;
      readonly value: string;
      readonly destination: string;
      readonly originUpdatedAtMs?: number;
      readonly originMemberId?: string;
    }
  | {
      readonly kind: "mcp-oauth";
      readonly serverName: string;
      readonly url: string;
      readonly destination: string;
      readonly tokenJson: string;
      /** Single-refresher owner member ID that arms proactive `refreshAhead`. */
      readonly refresherMemberId?: string;
      /** Monotonic fencing epoch bumped on refresher takeover; receivers reject lower epochs. */
      readonly epoch?: number;
      readonly originUpdatedAtMs?: number;
      readonly originMemberId?: string;
    }
  | {
      readonly kind: "provider-auth-store";
      readonly driverKey: string;
      readonly instanceId: string;
      readonly destination: string;
      readonly valueB64: string;
      readonly originUpdatedAtMs?: number;
      readonly originMemberId?: string;
    }
  | {
      readonly kind: "provider-auth-files";
      readonly driver: "antigravity";
      readonly instanceId: string;
      readonly destination: string;
      readonly files: Readonly<Record<string, string>>;
      /** SHA-256 digest of refresh token(s) inside `files`, so access-token refreshes do not ping-pong. */
      readonly refreshTokenDigest?: string;
      readonly originUpdatedAtMs?: number;
      readonly originMemberId?: string;
    }
  | {
      readonly kind: "issue-tracker-credential";
      readonly tracker: string;
      readonly accountId: string | null;
      readonly token: string;
      readonly fields: Readonly<Record<string, string>>;
      readonly destination: string;
      readonly originUpdatedAtMs?: number;
      readonly originMemberId?: string;
    }
  | {
      readonly kind: "relay-s3-creds";
      readonly destination: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
      readonly originUpdatedAtMs?: number;
      readonly originMemberId?: string;
    };

export interface ExtractedCredentialItem {
  readonly key: string;
  readonly payload: SyncedCredentialPayload;
}

export interface RelayS3TargetInfo {
  readonly endpoint: string;
  readonly bucket: string;
  readonly prefix?: string;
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
  if (parsed === null) return trimmed;
  // Normalize scheme and host (case-insensitive) while preserving case-sensitive path and query.
  return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname}${parsed.search}`;
}

function relayS3DestinationFingerprint(relayTarget: RelayS3TargetInfo | null | undefined): string {
  if (relayTarget === null || relayTarget === undefined) return "";
  const endpoint = normalizeUrlDestination(relayTarget.endpoint);
  const bucket = relayTarget.bucket.trim();
  const prefix = (relayTarget.prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (endpoint.length === 0 || bucket.length === 0) return "";
  return `s3:${endpoint}:${bucket}:${prefix}`;
}

export function issueTrackerDestinationFingerprint(
  tracker: string,
  accountId: string | null,
  fields: Readonly<Record<string, string>>,
): string {
  const normalizedTracker = tracker.trim();
  if (normalizedTracker.length === 0) return "";
  const normalizedFields: Record<string, string> = {};
  for (const key of Object.keys(fields).sort()) {
    const raw = fields[key];
    if (typeof raw !== "string") continue;
    const isUrlField =
      key.toLowerCase().includes("url") ||
      key.toLowerCase().includes("host") ||
      key.toLowerCase().includes("endpoint");
    normalizedFields[key] = isUrlField ? normalizeUrlDestination(raw) : raw.trim();
  }
  return `issue-tracker:${sha256Hex(
    canonicalizeJson({
      tracker: normalizedTracker,
      accountId: accountId ?? null,
      fields: normalizedFields,
    }),
  )}`;
}

function collectRefreshTokensFromJson(
  value: unknown,
  prefix: string,
  out: Array<readonly [string, string]>,
  depth = 0,
): void {
  if (depth > 4 || value === null || typeof value !== "object" || Array.isArray(value)) return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix.length > 0 ? `${prefix}.${key}` : key;
    if (
      typeof entry === "string" &&
      entry.trim().length > 0 &&
      (key === "refresh_token" || key === "refreshToken")
    ) {
      out.push([path, entry.trim()]);
    } else if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      collectRefreshTokensFromJson(entry, path, out, depth + 1);
    }
  }
}

/**
 * Extracts a stable SHA-256 digest of any OAuth refresh token(s) contained in Antigravity's
 * file-backed token JSON so hourly access-token refreshes do not churn the sync ledger.
 * Returns `null` when token files are opaque/non-JSON or contain no refresh token field.
 */
export function extractAntigravityRefreshTokenDigest(
  files: Readonly<Record<string, string>>,
): string | null {
  const refreshTokens: Array<readonly [string, string]> = [];
  const opaqueFileHashes: Array<readonly [string, string]> = [];
  for (const fileName of ANTIGRAVITY_SYNC_TOKEN_FILES) {
    const contentB64 = files[fileName];
    if (typeof contentB64 !== "string" || contentB64.length === 0) continue;
    const bytes = tryBase64ToBytes(contentB64);
    if (bytes === null) continue;
    let parsed: unknown;
    let isJson = false;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
      isJson = true;
    } catch {
      isJson = false;
    }
    const beforeCount = refreshTokens.length;
    if (isJson) {
      collectRefreshTokensFromJson(parsed, fileName, refreshTokens);
    }
    // Include raw hash for any co-located opaque/non-RT file so updates or additions to
    // `antigravity-oauth-token` still replicate even when `acp_token.json` has an unchanged RT.
    if (refreshTokens.length === beforeCount) {
      opaqueFileHashes.push([fileName, sha256Hex(contentB64)]);
    }
  }
  if (refreshTokens.length === 0) return null;
  refreshTokens.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  opaqueFileHashes.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256Hex(canonicalizeJson({ refreshTokens, opaqueFileHashes }));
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
      if (entry.value.trim().length > 0) {
        return [`${entry.name.toUpperCase()}=${normalizeUrlDestination(entry.value)}`];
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

const UNSAFE_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && !UNSAFE_RECORD_KEYS.has(key);
}

function providerConfigSecretName(slot: {
  readonly instanceId: string;
  readonly driver: string;
  readonly field: string;
  readonly serverHost?: string;
}): string {
  return (
    `provider-config-${b64url(slot.instanceId)}-${b64url(slot.driver)}-${b64url(slot.field)}` +
    (slot.serverHost === undefined ? "" : `-${b64url(slot.serverHost)}`)
  );
}

function settingsSecretSlotMap(
  settings: ServerSettings,
): ReadonlyMap<string, SettingsSecretSlotMeta> {
  const map = new Map<string, SettingsSecretSlotMeta>();

  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    const allowedSecretFields = PROVIDER_SECRET_FIELDS.get(instance.driver);
    const config =
      instance.config !== null &&
      typeof instance.config === "object" &&
      !Array.isArray(instance.config)
        ? (instance.config as Record<string, unknown>)
        : null;
    if (config !== null && allowedSecretFields !== undefined && allowedSecretFields.length > 0) {
      for (const field of allowedSecretFields) {
        if (!(field in config)) continue;
        const val = config[field];
        for (const [serverHost] of readSecretFieldValues(val)) {
          const slot: Extract<SettingsSecretSlotMeta, { readonly kind: "provider-config" }> = {
            kind: "provider-config",
            instanceId,
            driver: instance.driver,
            field,
            ...(serverHost !== null ? { serverHost } : {}),
          };
          map.set(providerConfigSecretName(slot), slot);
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
      if (PROFILE_SYNC_EXCLUDED_SC_SECRET_FIELDS.has(field)) continue;
      if (!(field in fields)) continue;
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
        if (!Object.hasOwn(settings.providerInstances, resolved.instanceId)) return "";
        const instance = settings.providerInstances[resolved.instanceId as ProviderInstanceId];
        return providerDestinationFingerprint(instance);
      }
      case "text-generator": {
        if (!isSafeRecordKey(resolved.id) || !Object.hasOwn(settings.textGenerators, resolved.id)) {
          return "";
        }
        const gen = settings.textGenerators[resolved.id as ProviderInstanceId];
        if (gen === undefined) return "";
        const normalizedUrl = normalizeUrlDestination(gen.baseUrl);
        return normalizedUrl.length > 0 ? `text-generator:${gen.kind}:${normalizedUrl}` : "";
      }
      case "usage-limit-source": {
        if (
          !isSafeRecordKey(resolved.id) ||
          !Object.hasOwn(settings.usageLimitSources, resolved.id)
        ) {
          return "";
        }
        const source =
          settings.usageLimitSources[resolved.id as keyof typeof settings.usageLimitSources];
        if (source === undefined) return "";
        const record = source as Record<string, unknown>;
        const normalizedUrl = normalizeUrlDestination(
          record.baseUrl ?? record.url ?? record.endpoint,
        );
        return normalizedUrl.length > 0 ? `usage:${normalizedUrl}` : "";
      }
      case "device-host": {
        const host = settings.easDeviceHosts.find((h) => h.id === resolved.id);
        return host !== undefined && host.id.length > 0 ? `eas:${host.id}` : "";
      }
      case "farm-device-host": {
        const host = settings.farmDeviceHosts.find((h) => h.id === resolved.id);
        if (host === undefined) return "";
        const normalizedUrl = normalizeUrlDestination(host.hubUrl);
        return normalizedUrl.length > 0 ? `farm:${normalizedUrl}` : "";
      }
      case "voice-cloud":
        return `voice:${resolved.provider}`;
      case "source-control": {
        if (!Object.hasOwn(settings.sourceControlHosts, resolved.hostKind)) return "";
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
    case "issue-tracker-credential":
      return [
        `issue-tracker-account/${issueTrackerAccountKey(payload.tracker, payload.accountId)}`,
      ];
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
          return [`device-host/eas/${slot.id}`];
        case "farm-device-host":
          return [`device-host/farm/${slot.id}`];
      }
    }
  }
}

/**
 * Returns the machine_override_keys (`${ns}/${key}`) that suppress publishing or materializing
 * this credential on a machine that locally overrides the owning resource.
 */
function validateSettingsSecretSlot(
  secretName: string,
  slot: SettingsSecretSlotMeta | undefined,
): boolean {
  if (slot === undefined) return false;
  switch (slot.kind) {
    case "provider-config": {
      const allowedFields = PROVIDER_SECRET_FIELDS.get(slot.driver);
      return (
        isSafeRecordKey(slot.field) &&
        allowedFields !== undefined &&
        allowedFields.includes(slot.field) &&
        (slot.serverHost === undefined || isSafeRecordKey(slot.serverHost)) &&
        secretName === providerConfigSecretName(slot)
      );
    }
    case "provider-env":
      return secretName === `provider-env-${b64url(slot.instanceId)}-${b64url(slot.variableName)}`;
    case "voice-cloud":
      return secretName === `voice-cloud-${slot.provider}`;
    case "source-control": {
      const allowedFields = SOURCE_CONTROL_HOST_SECRET_FIELDS.get(slot.hostKind);
      return (
        isSafeRecordKey(slot.hostKind) &&
        isSafeRecordKey(slot.field) &&
        !PROFILE_SYNC_EXCLUDED_SC_SECRET_FIELDS.has(slot.field) &&
        allowedFields !== undefined &&
        allowedFields.includes(slot.field) &&
        (slot.serverHost === undefined || isSafeRecordKey(slot.serverHost)) &&
        secretName ===
          sourceControlHostSecretName({
            kind: slot.hostKind,
            field: slot.field,
            serverHost: slot.serverHost ?? null,
          })
      );
    }
    case "text-generator":
      return (
        isSafeRecordKey(slot.id) &&
        resolveAllowedFieldFromSecretName({
          secretName,
          prefix: `text-generator-${b64url(slot.id)}`,
          allowedFields: TEXT_GENERATOR_SECRET_FIELDS,
        }) !== null
      );
    case "usage-limit-source":
      return (
        isSafeRecordKey(slot.id) &&
        resolveAllowedFieldFromSecretName({
          secretName,
          prefix: `usage-limit-source-${b64url(slot.id)}`,
          allowedFields: USAGE_LIMIT_SECRET_FIELDS,
          bareField: "managementKey",
        }) !== null
      );
    case "device-host":
      return (
        slot.id.length > 0 &&
        resolveAllowedFieldFromSecretName({
          secretName,
          prefix: `device-host-${b64url(slot.id)}`,
          allowedFields: EAS_DEVICE_HOST_SECRET_FIELDS,
        }) !== null
      );
    case "farm-device-host":
      return (
        slot.id.length > 0 &&
        resolveAllowedFieldFromSecretName({
          secretName,
          prefix: `farm-device-host-${b64url(slot.id)}`,
          allowedFields: FARM_DEVICE_HOST_SECRET_FIELDS,
        }) !== null
      );
  }
}

export function credentialOverrideKeys(payload: SyncedCredentialPayload): ReadonlyArray<string> {
  switch (payload.kind) {
    case "mcp-env-secret":
    case "mcp-oauth":
      return [`mcp/${payload.serverName}`, `mcp-switch/${payload.serverName}`];
    case "provider-auth-store":
    case "provider-auth-files":
      return [`provider/${payload.instanceId}`, `provider-exec/${payload.instanceId}`];
    case "issue-tracker-credential":
      return [
        `issue-tracker-account/${issueTrackerAccountKey(payload.tracker, payload.accountId)}`,
      ];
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
          return [
            `source-control-exec/${slot.hostKind}`,
            `source-control/${slot.hostKind}`,
            `settings/sourceControlHost.${slot.hostKind}`,
          ];
        case "text-generator":
          return [`text-generator/${slot.id}`];
        case "usage-limit-source":
          return [`usage-source/${slot.id}`];
        case "device-host":
          return [`device-host/eas/${slot.id}`];
        case "farm-device-host":
          return [`device-host/farm/${slot.id}`];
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
): {
  readonly files: Readonly<Record<string, string>>;
  readonly mtimes: Readonly<Record<string, number>>;
  readonly maxMtimeMs: number;
} | null {
  const instanceHash = sha256Hex(instanceId);
  const acpDir = NodePath.join(
    stateDir,
    "providers",
    "antigravity",
    instanceHash,
    "antigravity-acp",
  );
  const files: Record<string, string> = {};
  const mtimes: Record<string, number> = {};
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
      mtimes[fileName] = stat.mtimeMs;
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
  return hasTokenFile ? { files, mtimes, maxMtimeMs } : null;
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
      NodeFS.closeSync(writeFd);
      writeFd = null;
      NodeFS.renameSync(tmpPath, targetPath);
    } catch (error) {
      if (writeFd !== null) {
        try {
          NodeFS.closeSync(writeFd);
        } catch {
          // Best-effort close.
        }
      }
      try {
        NodeFS.unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup.
      }
      throw error;
    }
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
  readonly originMemberId?: string;
  readonly defaultMcpOAuthRefresherMemberId?: string;
  readonly mcpOAuthMetaBySecretKey?: ReadonlyMap<string, McpOAuthSyncMeta>;
  readonly issueTrackerAccounts?: ReadonlyArray<{
    readonly tracker: IssueTrackerKind;
    readonly accountId: IssueTrackerAccountId | null;
  }>;
}) {
  const items: Array<ExtractedCredentialItem> = [];
  const seenKeys = new Set<string>();
  const unreadableKeys = new Set<string>();
  const overrides = input.machineOverrideKeys ?? new Set<string>();
  const nowMs = input.wallNowMs ?? (yield* Clock.currentTimeMillis);
  const pushItem = (key: string, payload: SyncedCredentialPayload) => {
    if (seenKeys.has(key)) return;
    const overrideTargets = credentialOverrideKeys(payload);
    if (overrideTargets.some((target) => overrides.has(target))) return;
    if (payload.destination.length === 0) return;
    seenKeys.add(key);
    items.push({
      key,
      payload:
        input.originMemberId !== undefined
          ? { ...payload, originMemberId: input.originMemberId }
          : payload,
    });
  };

  type SecretReadResult<T> =
    | { readonly kind: "ok"; readonly value: T }
    | { readonly kind: "missing" }
    | { readonly kind: "error" };

  const readSecretText = (secretName: string): Effect.Effect<SecretReadResult<string>> =>
    input.secretStore === undefined
      ? Effect.succeed<SecretReadResult<string>>({ kind: "missing" })
      : Effect.result(input.secretStore.get(secretName)).pipe(
          Effect.map((res): SecretReadResult<string> => {
            if (res._tag === "Failure") return { kind: "error" };
            return Option.match(res.success, {
              onNone: () => ({ kind: "missing" }),
              onSome: (bytes) => ({ kind: "ok", value: UTF8_DECODER.decode(bytes) }),
            });
          }),
        );

  const readSecretBytes = (secretName: string): Effect.Effect<SecretReadResult<Uint8Array>> =>
    input.secretStore === undefined
      ? Effect.succeed<SecretReadResult<Uint8Array>>({ kind: "missing" })
      : Effect.result(input.secretStore.get(secretName)).pipe(
          Effect.map((res): SecretReadResult<Uint8Array> => {
            if (res._tag === "Failure") return { kind: "error" };
            return Option.match(res.success, {
              onNone: () => ({ kind: "missing" }),
              onSome: (bytes) => ({ kind: "ok", value: bytes }),
            });
          }),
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
    const credKey = `settings-secret/${slot.secretName}`;
    let rawValue =
      !slot.redacted && slot.inMemoryValue.length > 0 && slot.inMemoryValue !== SECRET_REDACTED
        ? slot.inMemoryValue
        : null;
    if (rawValue === null) {
      const readRes = yield* readSecretText(slot.secretName);
      if (readRes.kind === "error") {
        unreadableKeys.add(credKey);
        continue;
      }
      rawValue = readRes.kind === "ok" ? readRes.value : null;
    }
    if (rawValue === null || rawValue.length === 0) continue;
    const slotMeta = resolveSlotFromMap(slot.secretName, slotMap);
    const destination = settingsSecretDestination(input.settings, slot.secretName, slotMeta);
    pushItem(credKey, {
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
        if (!variable.sensitive) continue;
        const credKey = `mcp-secret/${b64url(serverName)}/env/${b64url(variable.name)}`;
        let value = !variable.valueRedacted && variable.value.length > 0 ? variable.value : null;
        if (value === null) {
          const readRes = yield* readSecretText(mcpEnvSecretName(serverName, "env", variable.name));
          if (readRes.kind === "error") {
            unreadableKeys.add(credKey);
            continue;
          }
          value = readRes.kind === "ok" ? readRes.value : null;
        }
        if (value === null || value.length === 0) continue;
        pushItem(credKey, {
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
        if (!variable.sensitive) continue;
        const credKey = `mcp-secret/${b64url(serverName)}/header/${b64url(variable.name)}`;
        let value = !variable.valueRedacted && variable.value.length > 0 ? variable.value : null;
        if (value === null) {
          const readRes = yield* readSecretText(
            mcpEnvSecretName(serverName, "header", variable.name),
          );
          if (readRes.kind === "error") {
            unreadableKeys.add(credKey);
            continue;
          }
          value = readRes.kind === "ok" ? readRes.value : null;
        }
        if (value === null || value.length === 0) continue;
        pushItem(credKey, {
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
      if (clientSecret !== undefined && clientSecret.sensitive) {
        const credKey = `mcp-secret/${b64url(serverName)}/oauth/clientSecret`;
        let value =
          !clientSecret.valueRedacted && clientSecret.value.length > 0 ? clientSecret.value : null;
        if (value === null) {
          const readRes = yield* readSecretText(
            mcpEnvSecretName(serverName, "oauth", "clientSecret"),
          );
          if (readRes.kind === "error") {
            unreadableKeys.add(credKey);
            value = null;
          } else {
            value = readRes.kind === "ok" ? readRes.value : null;
          }
        }
        if (value !== null && value.length > 0) {
          pushItem(credKey, {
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
      const oauthCredKey = `mcp-oauth/${b64url(serverName)}/${sha256Hex(transport.url).slice(0, 16)}`;
      const tokenRes = yield* readSecretText(oauthKey);
      if (tokenRes.kind === "error") {
        unreadableKeys.add(oauthCredKey);
      } else if (tokenRes.kind === "ok" && tokenRes.value.length > 0) {
        const mtime = secretFileMtimeMs(input.secretStore, oauthKey);
        const existingMeta = input.mcpOAuthMetaBySecretKey?.get(oauthKey);
        const refresherMemberId =
          existingMeta?.refresherMemberId ??
          input.defaultMcpOAuthRefresherMemberId ??
          input.originMemberId;
        const epoch = existingMeta?.epoch ?? 1;
        pushItem(oauthCredKey, {
          kind: "mcp-oauth",
          serverName,
          url: transport.url,
          destination: oauthDest,
          tokenJson: tokenRes.value,
          ...(refresherMemberId !== undefined ? { refresherMemberId } : {}),
          epoch,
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
        const refreshTokenDigest = extractAntigravityRefreshTokenDigest(read.files);
        pushItem(`provider-auth-files/antigravity/${b64url(instanceId)}`, {
          kind: "provider-auth-files",
          driver: "antigravity",
          instanceId,
          destination: providerDest,
          files: read.files,
          ...(refreshTokenDigest !== null ? { refreshTokenDigest } : {}),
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
        const credKey = `provider-auth-store/${driverKey}/${b64url(instanceId)}`;
        const rawRes = yield* readSecretBytes(secretName);
        if (rawRes.kind === "error") {
          unreadableKeys.add(credKey);
        } else if (rawRes.kind === "ok" && rawRes.value.byteLength > 0) {
          const mtime = secretFileMtimeMs(input.secretStore, secretName);
          pushItem(credKey, {
            kind: "provider-auth-store",
            driverKey,
            instanceId,
            destination: providerDest,
            valueB64: bytesToBase64(rawRes.value),
            originUpdatedAtMs: mtime ?? nowMs,
          });
        }
      }
    }
  }

  // 4. Standalone issue tracker account tokens (bound strictly to tracker + accountId + non-secret fields)
  if (input.issueTrackerAccounts !== undefined && input.issueTrackerAccounts.length > 0) {
    for (const acct of input.issueTrackerAccounts) {
      const secretName = issueTrackerSecretName(acct.tracker, acct.accountId);
      const accountKey = issueTrackerAccountKey(acct.tracker, acct.accountId);
      const credKey = `issue-tracker/${b64url(accountKey)}`;
      const rawRes = yield* readSecretBytes(secretName);
      if (rawRes.kind === "error") {
        unreadableKeys.add(credKey);
        continue;
      }
      if (rawRes.kind !== "ok" || rawRes.value.byteLength === 0) continue;
      const decoded = decodeIssueTrackerCredential(rawRes.value);
      if (decoded.token.trim().length === 0) continue;
      const dest = issueTrackerDestinationFingerprint(acct.tracker, acct.accountId, decoded.fields);
      const mtime = secretFileMtimeMs(input.secretStore, secretName);
      pushItem(credKey, {
        kind: "issue-tracker-credential",
        tracker: acct.tracker,
        accountId: acct.accountId,
        token: decoded.token,
        fields: decoded.fields,
        destination: dest,
        originUpdatedAtMs: mtime ?? nowMs,
      });
    }
  }

  // 5. BYO S3 Relay credentials (bound to endpoint + bucket + prefix)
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

  return {
    items: items as ReadonlyArray<ExtractedCredentialItem>,
    unreadableKeys: unreadableKeys as ReadonlySet<string>,
  };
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
    const originMemberId =
      typeof record.originMemberId === "string" && record.originMemberId.length > 0
        ? record.originMemberId
        : undefined;
    const provenance = {
      ...(originUpdatedAtMs !== undefined ? { originUpdatedAtMs } : {}),
      ...(originMemberId !== undefined ? { originMemberId } : {}),
    };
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
            ...provenance,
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
            ...provenance,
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
          const refresherMemberId =
            typeof record.refresherMemberId === "string" && record.refresherMemberId.length > 0
              ? record.refresherMemberId
              : undefined;
          const epoch =
            typeof record.epoch === "number" && Number.isInteger(record.epoch) && record.epoch >= 0
              ? record.epoch
              : undefined;
          return {
            kind: "mcp-oauth",
            serverName: record.serverName,
            url: record.url,
            destination: record.destination,
            tokenJson: record.tokenJson,
            ...(refresherMemberId !== undefined ? { refresherMemberId } : {}),
            ...(epoch !== undefined ? { epoch } : {}),
            ...provenance,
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
            ...provenance,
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
            ...(typeof record.refreshTokenDigest === "string" &&
            record.refreshTokenDigest.length > 0
              ? { refreshTokenDigest: record.refreshTokenDigest }
              : {}),
            ...provenance,
          };
        }
        return null;
      case "issue-tracker-credential":
        if (
          typeof record.tracker === "string" &&
          record.tracker.length > 0 &&
          (record.accountId === null || typeof record.accountId === "string") &&
          typeof record.token === "string" &&
          typeof record.destination === "string" &&
          record.fields !== null &&
          typeof record.fields === "object" &&
          !Array.isArray(record.fields)
        ) {
          const cleanFields: Record<string, string> = {};
          for (const [k, v] of Object.entries(record.fields as Record<string, unknown>)) {
            if (isSafeRecordKey(k) && typeof v === "string") {
              cleanFields[k] = v;
            }
          }
          return {
            kind: "issue-tracker-credential",
            tracker: record.tracker,
            accountId: record.accountId,
            token: record.token,
            fields: cleanFields,
            destination: record.destination,
            ...provenance,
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
            ...provenance,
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
      if (!variable.sensitive || variable.name !== variableName) {
        return variable;
      }
      if (variable.value === value && !variable.valueRedacted) {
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
      if (!variable.sensitive || variable.name !== variableName) {
        return variable;
      }
      if (variable.value === value && !variable.valueRedacted) {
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
    readonly mcpOAuthMetaBySecretKey?: ReadonlyMap<string, McpOAuthSyncMeta>;
    readonly onMcpOAuthMetaUpdate?: (
      secretKey: string,
      meta: McpOAuthSyncMeta,
    ) => Effect.Effect<boolean | void>;
    readonly onMcpOAuthEpochRejected?: (secretKey: string) => Effect.Effect<void>;
    readonly onRelayS3Creds?: (creds: {
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
    }) => Effect.Effect<void>;
    readonly approvedIssueTrackerAccounts?: ReadonlyMap<
      string,
      {
        readonly tracker: string;
        readonly accountId: string | null;
        readonly fields: Readonly<Record<string, string>>;
      }
    >;
    readonly onEnsureIssueTrackerAccount?: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId;
    }) => Effect.Effect<void, ProfileSyncError>;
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
      // Reject untrusted or missing slot metadata BEFORE Class B / override checks so a peer
      // cannot omit or spoof slot metadata to bypass approvals or machine overrides.
      if (
        cred.kind === "settings-secret" &&
        !validateSettingsSecretSlot(cred.secretName, cred.slot)
      ) {
        continue;
      }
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
          const localMeta = input.mcpOAuthMetaBySecretKey?.get(secretKey);
          const hasIncomingEpoch = cred.epoch !== undefined;
          const incomingEpoch = cred.epoch ?? 0;
          const localEpoch = localMeta?.epoch ?? 0;
          // Only enforce monotonic epoch fencing when the incoming payload carries an explicit epoch;
          // 0.40.0 peers omit `epoch` and fall back to freshness checks so their sign-ins still replicate.
          if (hasIncomingEpoch && incomingEpoch < localEpoch) {
            if (input.onMcpOAuthEpochRejected !== undefined) {
              yield* input.onMcpOAuthEpochRejected(secretKey).pipe(Effect.ignore);
            }
            settledIndexes.add(index);
            break;
          }
          const resolvedRefresher = cred.refresherMemberId ?? cred.originMemberId;
          const nowMs = yield* Clock.currentTimeMillis;
          const recordMeta = () =>
            resolvedRefresher !== undefined &&
            hasIncomingEpoch &&
            input.onMcpOAuthMetaUpdate !== undefined
              ? input
                  .onMcpOAuthMetaUpdate(secretKey, {
                    refresherMemberId: resolvedRefresher,
                    epoch: Math.max(incomingEpoch, localEpoch),
                    updatedAtMs: cred.originUpdatedAtMs ?? nowMs,
                  })
                  .pipe(Effect.map((saved) => saved !== false))
              : Effect.succeed(true);
          const existing = yield* input.secretStore.get(secretKey).pipe(
            Effect.map(Option.getOrNull),
            Effect.orElseSucceed(() => null),
          );
          const nextBytes = UTF8_ENCODER.encode(cred.tokenJson);
          // Only bypass freshness checks when an established local epoch fence is superseded by a
          // strictly higher failover epoch; when local metadata is absent (first sync after upgrade)
          // or incoming omits epoch (0.40.0 peer), preserve isIncomingOAuthNewer protection.
          const establishedHigherEpoch =
            localMeta !== undefined && hasIncomingEpoch && incomingEpoch > localEpoch;
          if (existing !== null && existing.byteLength > 0) {
            if (
              existing.byteLength === nextBytes.byteLength &&
              Buffer.compare(existing, nextBytes) === 0
            ) {
              const metaSaved = yield* recordMeta();
              if (metaSaved) {
                settledIndexes.add(index);
              }
              break;
            }
            if (!establishedHigherEpoch) {
              const localMtime = secretFileMtimeMs(input.secretStore, secretKey);
              if (
                !isIncomingOAuthNewer({
                  existingBytes: existing,
                  incomingBytes: nextBytes,
                  originUpdatedAtMs: cred.originUpdatedAtMs,
                  localMtimeMs: localMtime,
                  nowMs,
                })
              ) {
                settledIndexes.add(index);
                break;
              }
            }
          }
          const writeRes = yield* Effect.result(input.secretStore.set(secretKey, nextBytes));
          if (writeRes._tag === "Success") {
            const metaSaved = yield* recordMeta();
            appliedCount += 1;
            if (metaSaved) {
              settledIndexes.add(index);
            }
          }
          break;
        }
        case "provider-auth-store": {
          if (input.secretStore === undefined || input.currentSettings === null) break;
          const instance =
            input.currentSettings.providerInstances[cred.instanceId as ProviderInstanceId];
          if (instance === undefined) break;
          const allowedDriverSpec = PROVIDER_CREDENTIAL_STORE_DRIVERS.find(
            (spec) => spec.driver === instance.driver,
          );
          if (
            allowedDriverSpec === undefined ||
            !allowedDriverSpec.storeKeys.includes(cred.driverKey)
          ) {
            break;
          }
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
            const nowMs = yield* Clock.currentTimeMillis;
            if (
              !isIncomingOAuthNewer({
                existingBytes: existing,
                incomingBytes: rawBytes,
                originUpdatedAtMs: cred.originUpdatedAtMs,
                localMtimeMs: localMtime,
                nowMs,
              })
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
          const localRtDigest =
            existingFiles !== null
              ? extractAntigravityRefreshTokenDigest(existingFiles.files)
              : null;
          const incomingRtDigest =
            cred.refreshTokenDigest ?? extractAntigravityRefreshTokenDigest(cred.files);
          // Evaluate freshness per file so a partial write failure on file 2 retries file 2
          // instead of being masked by file 1's newer local mtime.
          const filesToWrite: Record<string, string> = {};
          const allowedFiles = new Set<string>(ANTIGRAVITY_SYNC_TOKEN_FILES);
          const nowMs = yield* Clock.currentTimeMillis;
          for (const [fileName, contentB64] of Object.entries(cred.files)) {
            if (!allowedFiles.has(fileName) || typeof contentB64 !== "string") continue;
            const incomingBytes = tryBase64ToBytes(contentB64);
            if (incomingBytes === null) continue;
            const existingB64 = existingFiles?.files[fileName];
            if (existingB64 === contentB64) continue;
            if (existingB64 !== undefined) {
              const localFileMtime = existingFiles?.mtimes[fileName] ?? 0;
              const existingBytes = tryBase64ToBytes(existingB64);
              if (
                existingBytes !== null &&
                !isIncomingOAuthNewer({
                  existingBytes,
                  incomingBytes,
                  originUpdatedAtMs: cred.originUpdatedAtMs,
                  localMtimeMs: localFileMtime > 0 ? localFileMtime : null,
                  nowMs,
                })
              ) {
                continue;
              }
              // When both sides already hold the exact same refresh token, avoid overwriting a
              // locally valid token file unless the incoming file proves a strictly newer expiry.
              if (
                localRtDigest !== null &&
                incomingRtDigest !== null &&
                localRtDigest === incomingRtDigest
              ) {
                const existingExp =
                  existingBytes !== null ? extractOAuthExpiryMs(existingBytes) : null;
                const incomingExp = extractOAuthExpiryMs(incomingBytes);
                if (!(incomingExp !== null && existingExp !== null && incomingExp > existingExp)) {
                  continue;
                }
              }
            }
            filesToWrite[fileName] = contentB64;
          }
          if (Object.keys(filesToWrite).length === 0) {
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
                  filesToWrite,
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
        case "issue-tracker-credential": {
          if (input.secretStore === undefined) break;
          const accountKey = issueTrackerAccountKey(cred.tracker, cred.accountId);
          const approvedMeta = input.approvedIssueTrackerAccounts?.get(accountKey);
          if (approvedMeta === undefined) break;
          const localDest = issueTrackerDestinationFingerprint(
            approvedMeta.tracker,
            approvedMeta.accountId,
            approvedMeta.fields,
          );
          if (!destinationMatchesStrict(cred.destination, localDest)) break;
          const tracker = approvedMeta.tracker as IssueTrackerKind;
          const accountId =
            approvedMeta.accountId !== null
              ? (approvedMeta.accountId as IssueTrackerAccountId)
              : null;
          if (accountId !== null && input.onEnsureIssueTrackerAccount !== undefined) {
            const ensureRes = yield* Effect.result(
              input.onEnsureIssueTrackerAccount({ tracker, accountId }),
            );
            if (ensureRes._tag === "Failure") break;
          }
          const secretName = issueTrackerSecretName(tracker, accountId);
          const encodedBytes = encodeIssueTrackerCredential({
            token: cred.token,
            fields: approvedMeta.fields,
          });
          const existingRes = yield* Effect.result(input.secretStore.get(secretName));
          if (existingRes._tag === "Failure") break;
          if (
            Option.isSome(existingRes.success) &&
            Buffer.compare(Buffer.from(existingRes.success.value), Buffer.from(encodedBytes)) === 0
          ) {
            settledIndexes.add(index);
            break;
          }
          const writeRes = yield* Effect.result(input.secretStore.set(secretName, encodedBytes));
          if (writeRes._tag === "Success") {
            appliedCount += 1;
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
          if (!secret.sensitive) {
            return { value: secret.value, redacted: secret.redacted };
          }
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
        // (e.g., fresh join before a provider-config / voice-cloud / source-control / generator /
        // usage-limit-source / device-host field exists in local settings).
        const nextProviderInstances: Record<string, ProviderInstanceConfig> = {
          ...mapped.providerInstances,
        };
        const nextSourceControl: Record<string, Record<string, unknown>> = {
          ...(mapped.sourceControlHosts as Record<string, Record<string, unknown>>),
        };
        const nextCloudSpeech: Record<string, unknown> = { ...mapped.cloudSpeechCredentials };
        const nextTextGenerators: Record<string, Record<string, unknown>> = {
          ...(mapped.textGenerators as Record<string, Record<string, unknown>>),
        };
        const nextUsageLimitSources: Record<string, Record<string, unknown>> = {
          ...(mapped.usageLimitSources as Record<string, Record<string, unknown>>),
        };
        const nextEasDeviceHosts: Array<Record<string, unknown>> = mapped.easDeviceHosts.map(
          (host) => ({ ...(host as Record<string, unknown>) }),
        );
        const nextFarmDeviceHosts: Array<Record<string, unknown>> = mapped.farmDeviceHosts.map(
          (host) => ({ ...(host as Record<string, unknown>) }),
        );

        for (const [secretName, incoming] of settingsSecretsByName) {
          if (matchedSecretNames.has(secretName)) continue;
          const slot = incoming.slot;
          if (slot === undefined) continue;

          if (slot.kind === "provider-config") {
            const allowedFields = PROVIDER_SECRET_FIELDS.get(slot.driver);
            if (
              !isSafeRecordKey(slot.field) ||
              allowedFields === undefined ||
              !allowedFields.includes(slot.field) ||
              (slot.serverHost !== undefined && !isSafeRecordKey(slot.serverHost)) ||
              secretName !== providerConfigSecretName(slot)
            ) {
              continue;
            }
            const instance = nextProviderInstances[slot.instanceId];
            if (instance === undefined || instance.driver !== slot.driver) continue;
            const localDest = providerDestinationFingerprint(instance);
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            const cfg =
              instance.config !== null && typeof instance.config === "object"
                ? { ...(instance.config as Record<string, unknown>) }
                : {};
            if (slot.serverHost === undefined) {
              if (cfg[slot.field] === incoming.value) {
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
                !Array.isArray(cfg[slot.field])
                  ? { ...(cfg[slot.field] as Record<string, unknown>) }
                  : {};
              if (existingMap[slot.serverHost] === incoming.value) {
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
            if (secretName !== `voice-cloud-${slot.provider}`) continue;
            const localDest = `voice:${slot.provider}`;
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            if (nextCloudSpeech[slot.provider] === incoming.value) {
              settledIndexes.add(incoming.index);
            } else {
              nextCloudSpeech[slot.provider] = incoming.value;
              mutatedContainers.add("cloudSpeechCredentials");
              pendingSettledAfterSettingsWrite.add(incoming.index);
              batchAppliedDelta += 1;
            }
          } else if (slot.kind === "source-control") {
            const allowedFields = SOURCE_CONTROL_HOST_SECRET_FIELDS.get(slot.hostKind);
            if (
              !isSafeRecordKey(slot.hostKind) ||
              !isSafeRecordKey(slot.field) ||
              PROFILE_SYNC_EXCLUDED_SC_SECRET_FIELDS.has(slot.field) ||
              allowedFields === undefined ||
              !allowedFields.includes(slot.field) ||
              (slot.serverHost !== undefined && !isSafeRecordKey(slot.serverHost)) ||
              secretName !==
                sourceControlHostSecretName({
                  kind: slot.hostKind,
                  field: slot.field,
                  serverHost: slot.serverHost ?? null,
                })
            ) {
              continue;
            }
            // Fresh receivers may not yet have `sourceControlHosts[hostKind]` when a host only
            // carries static PATs with no custom shared/exec fields; scaffold `{}` so synced PATs apply.
            const existingHost = nextSourceControl[slot.hostKind] ?? {};
            const localDest = `source-control:${slot.hostKind}:${slot.field}:${slot.serverHost ?? ""}`;
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            const existingHostConfig = { ...existingHost };
            if (slot.serverHost === undefined) {
              if (existingHostConfig[slot.field] === incoming.value) {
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
                !Array.isArray(existingHostConfig[slot.field])
                  ? { ...(existingHostConfig[slot.field] as Record<string, unknown>) }
                  : {};
              if (existingMap[slot.serverHost] === incoming.value) {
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
          } else if (slot.kind === "text-generator") {
            if (!isSafeRecordKey(slot.id) || !Object.hasOwn(nextTextGenerators, slot.id)) continue;
            const resolvedField = resolveAllowedFieldFromSecretName({
              secretName,
              prefix: `text-generator-${b64url(slot.id)}`,
              allowedFields: TEXT_GENERATOR_SECRET_FIELDS,
            });
            const existingGen = nextTextGenerators[slot.id];
            if (resolvedField === null || existingGen === undefined) continue;
            const localDest = settingsSecretDestination(currentSettingsSnapshot, secretName, slot);
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            const applied = applyFreshJoinFieldValue(
              existingGen,
              resolvedField.field,
              resolvedField.serverHost,
              incoming.value,
            );
            if (applied.status === "settled") {
              settledIndexes.add(incoming.index);
            } else {
              nextTextGenerators[slot.id] = applied.next;
              mutatedContainers.add("textGenerators");
              pendingSettledAfterSettingsWrite.add(incoming.index);
              batchAppliedDelta += 1;
            }
          } else if (slot.kind === "usage-limit-source") {
            if (!isSafeRecordKey(slot.id) || !Object.hasOwn(nextUsageLimitSources, slot.id)) {
              continue;
            }
            const resolvedField = resolveAllowedFieldFromSecretName({
              secretName,
              prefix: `usage-limit-source-${b64url(slot.id)}`,
              allowedFields: USAGE_LIMIT_SECRET_FIELDS,
              bareField: "managementKey",
            });
            const existingSource = nextUsageLimitSources[slot.id];
            if (resolvedField === null || existingSource === undefined) continue;
            const localDest = settingsSecretDestination(currentSettingsSnapshot, secretName, slot);
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            const applied = applyFreshJoinFieldValue(
              existingSource,
              resolvedField.field,
              resolvedField.serverHost,
              incoming.value,
            );
            if (applied.status === "settled") {
              settledIndexes.add(incoming.index);
            } else {
              nextUsageLimitSources[slot.id] = applied.next;
              mutatedContainers.add("usageLimitSources");
              pendingSettledAfterSettingsWrite.add(incoming.index);
              batchAppliedDelta += 1;
            }
          } else if (slot.kind === "device-host") {
            const resolvedField = resolveAllowedFieldFromSecretName({
              secretName,
              prefix: `device-host-${b64url(slot.id)}`,
              allowedFields: EAS_DEVICE_HOST_SECRET_FIELDS,
            });
            const hostIndex = nextEasDeviceHosts.findIndex((host) => host.id === slot.id);
            if (resolvedField === null || hostIndex < 0) continue;
            const localDest = settingsSecretDestination(currentSettingsSnapshot, secretName, slot);
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            const existingHost = nextEasDeviceHosts[hostIndex]!;
            const applied = applyFreshJoinFieldValue(
              existingHost,
              resolvedField.field,
              resolvedField.serverHost,
              incoming.value,
            );
            if (applied.status === "settled") {
              settledIndexes.add(incoming.index);
            } else {
              nextEasDeviceHosts[hostIndex] = applied.next;
              mutatedContainers.add("easDeviceHosts");
              pendingSettledAfterSettingsWrite.add(incoming.index);
              batchAppliedDelta += 1;
            }
          } else if (slot.kind === "farm-device-host") {
            const resolvedField = resolveAllowedFieldFromSecretName({
              secretName,
              prefix: `farm-device-host-${b64url(slot.id)}`,
              allowedFields: FARM_DEVICE_HOST_SECRET_FIELDS,
            });
            const hostIndex = nextFarmDeviceHosts.findIndex((host) => host.id === slot.id);
            if (resolvedField === null || hostIndex < 0) continue;
            const localDest = settingsSecretDestination(currentSettingsSnapshot, secretName, slot);
            if (!destinationMatchesStrict(incoming.destination, localDest)) continue;
            const existingHost = nextFarmDeviceHosts[hostIndex]!;
            const applied = applyFreshJoinFieldValue(
              existingHost,
              resolvedField.field,
              resolvedField.serverHost,
              incoming.value,
            );
            if (applied.status === "settled") {
              settledIndexes.add(incoming.index);
            } else {
              nextFarmDeviceHosts[hostIndex] = applied.next;
              mutatedContainers.add("farmDeviceHosts");
              pendingSettledAfterSettingsWrite.add(incoming.index);
              batchAppliedDelta += 1;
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
              ? { textGenerators: nextTextGenerators as ServerSettings["textGenerators"] }
              : {}),
            ...(mutatedContainers.has("usageLimitSources")
              ? {
                  usageLimitSources: nextUsageLimitSources as ServerSettings["usageLimitSources"],
                }
              : {}),
            ...(mutatedContainers.has("easDeviceHosts")
              ? {
                  easDeviceHosts: nextEasDeviceHosts as unknown as ServerSettings["easDeviceHosts"],
                }
              : {}),
            ...(mutatedContainers.has("farmDeviceHosts")
              ? {
                  farmDeviceHosts:
                    nextFarmDeviceHosts as unknown as ServerSettings["farmDeviceHosts"],
                }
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
