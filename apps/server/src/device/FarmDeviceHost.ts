/**
 * Devices leased from an aislopware Device Farm hub (https://github.com/aislopware/devicefarm).
 * Talks directly to the hub's HTTP, SSE, and WebSocket APIs without spawning local CLI helpers.
 */
// oxlint-disable effecttsgo/node-builtin-import -- packs .app bundles with tar for Farm upload.
import * as NodeChildProcess from "node:child_process";

import {
  DeviceActionUnavailableError,
  DeviceBootError,
  type DeviceFarmAgentSummary,
  type DeviceFarmDiscoveredHub,
  type DeviceFarmLimits,
  type DeviceFarmMetadata,
  type DeviceHostSummary,
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DevicePlatform,
  type DevicePlatformAvailability,
  type DeviceSettings,
  type FarmDeviceHostConfig,
  type ServerSettingsError,
  type SettingsSecretValue,
} from "@onicode/contracts";
import { AgentDeviceHeader } from "@onicode/devicefarm-contracts/agentDevice";
import { IDEMPOTENCY_KEY_HEADER } from "@onicode/devicefarm-contracts/api";
import { CatalogTemplate, DeviceCapabilities } from "@onicode/devicefarm-contracts/domain";
import { ApiErrorBody, clientCodeForStatus } from "@onicode/devicefarm-contracts/errors";
import {
  Access,
  CatalogView,
  DeviceView,
  HUB_EVENT_LAGGED,
  HubEvent,
  IdentityView,
  LeaseView,
  StatusView,
  WhoAmI,
} from "@onicode/devicefarm-contracts/views";
import { ConfigStore, FarmClient, LocalDaemon, Url } from "@onicode/devicefarm-core/client";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@onicode/shared/HostProcess";
import { truncate } from "@onicode/shared/String";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Sse from "effect/encoding/Sse";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { parse as parseToml } from "smol-toml";

import type { IosDiagOp } from "@onicode/devicefarm-contracts/iosDiag";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { parseFarmAppState, parseFarmTextSize, planFarmDeviceAction } from "./DeviceActions.ts";
import * as DeviceHost from "./DeviceHost.ts";

const REQUEST_TIMEOUT = Duration.seconds(15);
const PROBE_TIMEOUT = Duration.seconds(3);
const SSE_CONNECT_TIMEOUT = Duration.seconds(20);
// vphone cold boots and fresh simulator images can take several minutes to prepare.
const OPEN_TIMEOUT = Duration.minutes(8);
const SCREENSHOT_TIMEOUT = Duration.seconds(50);
const LOGS_TIMEOUT = Duration.seconds(30);
const IOS_DIAG_TIMEOUT = Duration.seconds(195);
const INSTALL_TIMEOUT = Duration.minutes(3);
const RENEW_INTERVAL = Duration.minutes(2);
const RENEW_EXTENSION_MINUTES = 15;
const RENEW_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;
const LEASE_ACTIVE_WINDOW_MS = Duration.toMillis(Duration.minutes(10));
const HARD_MAX_ACTIVE_LEASE_MINUTES = 6 * 60;
const FLEET_CACHE_TTL_MS = 30_000;
const SHORT_COALESCE_TTL_MS = 5_000;
const UNLIMITED_LEASE_THRESHOLD = 1_000_000;

const AVCC_STREAM_PATH = /^\/vendor\/serve-sim\/helper\/([^/]+)\/stream\.avcc$/;
const MJPEG_STREAM_PATH = /^\/vendor\/serve-sim\/helper\/([^/]+)\/stream\.mjpeg$/;
const INPUT_PATH = "/vendor/serve-sim/helper/ws";
const TEMPLATE_PREFIX = "farm-tpl:";
export const FARM_SELECTOR_PREFIX = "farm-selector:";

const UNUSABLE_STATES = new Set(["unavailable", "offline", "error", "quarantined", "deleted"]);
const TERMINAL_LEASE_ACTIONS = new Set([
  "released",
  "revoked",
  "expired",
  "abandoned",
  "prepare-failed",
  "prepare-cancelled",
  "ended",
  "deleted",
  "cancelled",
]);
const GENERIC_DEVICE_NAMES = new Set(["iphone", "ipad", "android", "phone", "tablet", "device"]);

const isFarmHttpResponseError = Schema.is(FarmClient.FarmHttpResponseError);
const isFarmTransportError = Schema.is(FarmClient.FarmTransportError);
const isFarmConfigError = Schema.is(FarmClient.FarmConfigError);
const isFarmAgentDeviceRpcError = Schema.is(FarmClient.FarmAgentDeviceRpcError);

const isFarmClientError = (value: unknown): value is FarmClient.FarmClientError =>
  FarmClient.isFarmHttpError(value) ||
  isFarmHttpResponseError(value) ||
  isFarmTransportError(value) ||
  isFarmConfigError(value) ||
  isFarmAgentDeviceRpcError(value);

// Compat schemas keep older Device Farm hubs (pre-contract fields, ISO timestamps, or omitted
// metadata) decoding cleanly after trying the canonical `@onicode/devicefarm-contracts` schemas.

const CompatApiErrorBody = Schema.Struct({
  error: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  hint: Schema.optional(Schema.NullOr(Schema.String)),
  reasons: Schema.optional(Schema.Array(Schema.String)),
  details: Schema.optional(Schema.String),
});
const decodeApiErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([ApiErrorBody, CompatApiErrorBody])),
);

const CompatLeaseLimits = Schema.Struct({
  max_leases: Schema.optional(Schema.NullOr(Schema.Number)),
  default_minutes: Schema.optional(Schema.NullOr(Schema.Number)),
  max_minutes: Schema.optional(Schema.NullOr(Schema.Number)),
  max_concurrent_leases: Schema.optional(Schema.NullOr(Schema.Number)),
  default_lease_minutes: Schema.optional(Schema.NullOr(Schema.Number)),
  max_lease_minutes: Schema.optional(Schema.NullOr(Schema.Number)),
});

const WhoAmIWithExtras = Schema.Struct({
  ...WhoAmI.fields,
  role: Schema.optional(Schema.NullOr(Schema.String)),
  auth: Schema.optional(Schema.NullOr(Schema.String)),
  version: Schema.optional(Schema.NullOr(Schema.String)),
});
const CompatWhoAmI = Schema.Struct({
  principal: Schema.String,
  kind: Schema.optional(Schema.NullOr(Schema.String)),
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
  admin: Schema.optional(Schema.Boolean),
  role: Schema.optional(Schema.NullOr(Schema.String)),
  auth: Schema.optional(Schema.NullOr(Schema.String)),
  version: Schema.optional(Schema.NullOr(Schema.String)),
  limits: Schema.optional(Schema.NullOr(CompatLeaseLimits)),
});
const decodeWhoAmI = Schema.decodeUnknownEffect(Schema.Union([WhoAmIWithExtras, CompatWhoAmI]));

const CompatIdentityView = Schema.Struct({
  name: Schema.String,
  role: Schema.optional(Schema.NullOr(Schema.String)),
  principal: Schema.optional(Schema.NullOr(Schema.String)),
  admin: Schema.optional(Schema.Boolean),
  limits: Schema.optional(Schema.NullOr(CompatLeaseLimits)),
});
const decodeIdentityFallback = Schema.decodeUnknownEffect(
  Schema.Union([IdentityView, CompatIdentityView]),
);

const FarmHealth = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  version: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeHealthJson = Schema.decodeUnknownOption(Schema.fromJsonString(FarmHealth));

const CompatDeviceView = Schema.Struct({
  id: Schema.String,
  platform: Schema.String,
  kind: Schema.String,
  driver: Schema.optional(Schema.NullOr(Schema.String)),
  serial: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  os_version: Schema.optional(Schema.NullOr(Schema.String)),
  class: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  capabilities: Schema.optional(Schema.NullOr(DeviceCapabilities)),
  agent: Schema.optional(Schema.NullOr(Schema.String)),
  online: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  leased_by: Schema.optional(Schema.NullOr(Schema.String)),
  lease_id: Schema.optional(Schema.NullOr(Schema.String)),
  lease_expires_at: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
});
const FarmDeviceItem = Schema.Union([DeviceView, CompatDeviceView]);
const decodeDeviceList = Schema.decodeUnknownEffect(Schema.Array(FarmDeviceItem));

const CompatStatusView = Schema.Struct({
  version: Schema.optional(Schema.NullOr(Schema.String)),
  queue: Schema.optional(Schema.Number),
  agents: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        drained: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
});
const decodeStatus = Schema.decodeUnknownEffect(Schema.Union([StatusView, CompatStatusView]));

const CompatCatalogTemplate = Schema.Struct({
  id: Schema.String,
  platform: Schema.String,
  driver: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.String,
  class: Schema.optional(Schema.NullOr(Schema.String)),
  os_version: Schema.optional(Schema.NullOr(Schema.String)),
  image_tag: Schema.optional(Schema.NullOr(Schema.String)),
  agents: Schema.optional(Schema.Array(Schema.String)),
});
const FarmCatalogTemplate = Schema.Union([CatalogTemplate, CompatCatalogTemplate]);
type FarmCatalogTemplate = typeof FarmCatalogTemplate.Type;

const CompatCatalogView = Schema.Struct({
  templates: Schema.optional(Schema.Array(FarmCatalogTemplate)),
});
const decodeCatalog = Schema.decodeUnknownEffect(Schema.Union([CatalogView, CompatCatalogView]));

const CompatAccess = Schema.Struct({
  adb: Schema.optional(Schema.NullOr(Schema.String)),
  agent_device_url: Schema.optional(Schema.NullOr(Schema.String)),
  agent_device_token: Schema.optional(Schema.NullOr(Schema.String)),
  device_selector: Schema.optional(Schema.NullOr(Schema.String)),
  stream_url: Schema.optional(Schema.NullOr(Schema.String)),
  mjpeg_url: Schema.optional(Schema.NullOr(Schema.String)),
  input_ws_url: Schema.optional(Schema.NullOr(Schema.String)),
  screenshot_url: Schema.optional(Schema.NullOr(Schema.String)),
});

const CompatLeaseView = Schema.Struct({
  id: Schema.String,
  device_id: Schema.String,
  platform: Schema.String,
  device_name: Schema.optional(Schema.NullOr(Schema.String)),
  expires_at: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  access: Schema.optional(Schema.NullOr(Schema.Union([Access, CompatAccess]))),
});
const FarmLeaseResponse = Schema.Union([LeaseView, CompatLeaseView]);
const decodeLease = Schema.decodeUnknownEffect(FarmLeaseResponse);
const decodeLeaseOption = Schema.decodeUnknownOption(FarmLeaseResponse);

const decodeHubEventJson = Schema.decodeUnknownOption(Schema.fromJsonString(HubEvent));
const LegacyLeaseChangedEvent = Schema.Struct({
  lease_id: Schema.optional(Schema.String),
  device_id: Schema.optional(Schema.String),
  action: Schema.optional(Schema.String),
});
const decodeLegacyLeaseChangedEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(LegacyLeaseChangedEvent),
);

const LegacyDefaultHub = Schema.Struct({
  default_hub: Schema.optionalKey(Schema.String),
});
const decodeLegacyDefaultHub = Schema.decodeUnknownOption(LegacyDefaultHub);

interface Lease {
  readonly leaseId: string;
  readonly farmDeviceId: string;
  readonly platform: DevicePlatform;
  readonly physical: boolean;
  readonly name: string;
  readonly version: string;
  readonly driver?: string | undefined;
  readonly agentId?: string | undefined;
  readonly model?: string | undefined;
  readonly stream: boolean;
  readonly mjpeg: boolean;
  readonly screenshot: boolean;
  readonly agentDevice: boolean;
  readonly stopOnRelease: boolean;
  readonly requestedMinutes: number;
  readonly streamUrl: string;
  readonly mjpegUrl: string;
  readonly inputWsUrl: string;
  readonly screenshotUrl: string;
  readonly agentDeviceUrl?: string | undefined;
  readonly agentDeviceToken?: string | undefined;
  /** Token used when acquiring the lease; release and renew never depend on re-reading settings. */
  readonly authToken: string | null;
  expiresAt?: string | undefined;
  lastActivityMs: number;
  appliedSettings: DeviceSettings;
}

export interface ParsedFarmHubProfile {
  readonly name: string;
  readonly url: string;
  readonly token?: string | undefined;
  readonly tokenFile?: string | undefined;
}

export interface ParsedFarmConfig {
  readonly defaultHub?: string | undefined;
  readonly legacyHub?: string | undefined;
  readonly legacyToken?: string | undefined;
  readonly legacyTokenFile?: string | undefined;
  readonly hubs: ReadonlyArray<ParsedFarmHubProfile>;
}

export const normalizeHubUrl = (raw: string | undefined): string | null => {
  const trimmed = Url.nonEmptyTrimmed(raw);
  if (trimmed === undefined) return null;
  const normalized = Url.normalizeHubUrl(trimmed);
  if (Result.isFailure(normalized)) return null;
  try {
    const parsed = new URL(normalized.success);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
};

const normalizedHttpOrigin = (raw: string): string | null => {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    else if (parsed.protocol === "wss:") parsed.protocol = "https:";
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
};

const sameOrigin = (left: string, right: string): boolean => {
  const leftOrigin = normalizedHttpOrigin(left);
  const rightOrigin = normalizedHttpOrigin(right);
  return leftOrigin !== null && leftOrigin === rightOrigin;
};

/**
 * Resolves a hub-provided lease access URL, restores https/wss when a TLS-terminating
 * reverse proxy rewrote it to port 80, and rejects disallowed schemes or cross-origin URLs
 * so hub credentials are never forwarded elsewhere.
 */
export const normalizeProxyUrl = (hubUrl: string, rawUrl: string): string | null => {
  try {
    const hub = new URL(hubUrl);
    const resolved = new URL(rawUrl, hub);
    if (
      resolved.protocol !== "http:" &&
      resolved.protocol !== "https:" &&
      resolved.protocol !== "ws:" &&
      resolved.protocol !== "wss:"
    ) {
      return null;
    }
    const upgraded = new URL(Url.normalizeProxyUrl(hub.origin, resolved.toString()));
    if (!sameOrigin(hubUrl, upgraded.toString())) return null;
    return upgraded.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
};

const readLegacyDefaultHub = (content: string): string | undefined => {
  if (!content.includes("default_hub")) return undefined;
  try {
    const raw: unknown = parseToml(content);
    const parsed = decodeLegacyDefaultHub(raw);
    return Option.isSome(parsed) ? Url.nonEmptyTrimmed(parsed.value.default_hub) : undefined;
  } catch {
    return undefined;
  }
};

/** Parses the hub profiles and top-level defaults from `~/.config/farm/config.toml`. */
export const parseFarmConfigToml = (content: string): ParsedFarmConfig => {
  const parsed = ConfigStore.parseFarmConfig(content);
  if (Result.isFailure(parsed)) return { hubs: [] };
  const model = parsed.success;
  const defaultHub = Url.nonEmptyTrimmed(model.current) ?? readLegacyDefaultHub(content);
  const legacyHub = normalizeHubUrl(model.hub) ?? undefined;
  const legacyToken = Url.nonEmptyTrimmed(model.token);
  const legacyTokenFile = Url.nonEmptyTrimmed(model.token_file);

  const hubs: Array<ParsedFarmHubProfile> = [];
  for (const [name, entry] of Object.entries(model.hubs)) {
    const url = normalizeHubUrl(entry.url);
    if (!url) continue;
    const token = Url.nonEmptyTrimmed(entry.token);
    const tokenFile = Url.nonEmptyTrimmed(entry.token_file);
    hubs.push({
      name,
      url,
      ...(token ? { token } : {}),
      ...(tokenFile ? { tokenFile } : {}),
    });
  }

  return {
    ...(defaultHub ? { defaultHub } : {}),
    ...(legacyHub ? { legacyHub } : {}),
    ...(legacyToken ? { legacyToken } : {}),
    ...(legacyTokenFile ? { legacyTokenFile } : {}),
    hubs,
  };
};

const homeDir = (environment: NodeJS.ProcessEnv): string | undefined =>
  Url.nonEmptyTrimmed(environment.HOME) ?? Url.nonEmptyTrimmed(environment.USERPROFILE);

const expandHome = (filePath: string, environment: NodeJS.ProcessEnv, path: Path.Path): string =>
  ConfigStore.expandCredentialPath(
    filePath.startsWith("~\\") ? `~/${filePath.slice(2)}` : filePath,
    environment,
    homeDir(environment),
    path,
  );

const readTrimmedFile = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.readFileString(filePath).pipe(
    Effect.map((text) => text.trim() || null),
    Effect.orElseSucceed(() => null),
  );

const readFarmConfigFile = Effect.fn("FarmDeviceHost.readFarmConfigFile")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
) {
  const candidates: Array<string> = [];
  const addCandidate = (candidate: string | undefined) => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  };
  const home = homeDir(environment);
  const explicit = Url.nonEmptyTrimmed(environment.FARM_CONFIG);
  if (explicit) addCandidate(expandHome(explicit, environment, path));
  addCandidate(ConfigStore.resolveConfigPath(environment, home, path));
  if (home) {
    addCandidate(path.join(home, ".config", "farm", "config.toml"));
    addCandidate(path.join(home, "Library", "Application Support", "farm", "config.toml"));
  }
  for (const candidate of candidates) {
    const content = yield* fs.readFileString(candidate).pipe(Effect.option);
    if (Option.isSome(content)) return parseFarmConfigToml(content.value);
  }
  return null;
});

const readLocalDaemonInfo = Effect.fn("FarmDeviceHost.readLocalDaemonInfo")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
) {
  const home = homeDir(environment);
  const localDir =
    Url.nonEmptyTrimmed(environment.FARM_LOCAL_DIR) ??
    Url.nonEmptyTrimmed(environment.FARM_HOME) ??
    Url.nonEmptyTrimmed(environment.FARM_STATE_DIR) ??
    (home ? path.join(home, ".farm") : undefined);
  if (!localDir) return null;
  const paths = LocalDaemon.pathsForRoot(localDir, path);
  const rawUrl = yield* readTrimmedFile(fs, paths.urlFile);
  const hubUrl = normalizeHubUrl(rawUrl ?? undefined);
  if (!hubUrl) return null;
  const token = yield* readTrimmedFile(fs, paths.tokenFile);
  return { hubUrl, token };
});

export type FarmTokenSource = "settings" | "env" | "config" | "local";

/**
 * Resolves a bearer token for `hubUrl` in priority order: saved Settings secret, matching
 * `FARM_HUB`/`FARM_TOKEN`, matching `~/.config/farm/config.toml` profile, or matching local
 * daemon `~/.farm/local.token`. Returns null when no token is configured (e.g. Tailscale WhoIs).
 */
export const resolveFarmToken = Effect.fn("FarmDeviceHost.resolveToken")(function* (
  secrets: SecretResolver.SecretResolver["Service"],
  hubUrl: string,
  saved: { readonly hubUrl: string; readonly token: SettingsSecretValue } | undefined,
  environment: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (saved?.token && sameOrigin(saved.hubUrl, hubUrl)) {
    return {
      token: yield* requireSettingsSecret(secrets, saved.token),
      source: "settings" as const satisfies FarmTokenSource,
    };
  }
  const envHub = normalizeHubUrl(environment.FARM_HUB);
  const envToken = Url.nonEmptyTrimmed(environment.FARM_TOKEN);
  if (envHub && envToken && sameOrigin(envHub, hubUrl)) {
    return { token: envToken, source: "env" as const satisfies FarmTokenSource };
  }
  const parsed = yield* readFarmConfigFile(fs, path, environment);
  if (parsed) {
    const profile = parsed.hubs.find((candidate) => sameOrigin(candidate.url, hubUrl));
    if (profile) {
      if (profile.token) {
        return { token: profile.token, source: "config" as const satisfies FarmTokenSource };
      }
      if (profile.tokenFile) {
        const fileToken = yield* readTrimmedFile(
          fs,
          expandHome(profile.tokenFile, environment, path),
        );
        if (fileToken) {
          return { token: fileToken, source: "config" as const satisfies FarmTokenSource };
        }
      }
    }
    if (parsed.legacyHub && sameOrigin(parsed.legacyHub, hubUrl)) {
      if (parsed.legacyToken) {
        return { token: parsed.legacyToken, source: "config" as const satisfies FarmTokenSource };
      }
      if (parsed.legacyTokenFile) {
        const fileToken = yield* readTrimmedFile(
          fs,
          expandHome(parsed.legacyTokenFile, environment, path),
        );
        if (fileToken) {
          return { token: fileToken, source: "config" as const satisfies FarmTokenSource };
        }
      }
    }
  }
  if (Url.isLoopbackUrl(hubUrl)) {
    const local = yield* readLocalDaemonInfo(fs, path, environment);
    if (local?.token && sameOrigin(local.hubUrl, hubUrl)) {
      return { token: local.token, source: "local" as const satisfies FarmTokenSource };
    }
  }
  return null;
});

/** Picks the server's default configured Device Farm hub when no explicit URL is given. */
export const defaultFarmHubUrl = Effect.fn("FarmDeviceHost.defaultHubUrl")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const envHub = normalizeHubUrl(environment.FARM_HUB);
  if (envHub) return envHub;
  const parsed = yield* readFarmConfigFile(fs, path, environment);
  if (parsed) {
    if (parsed.defaultHub) {
      const match = parsed.hubs.find((hub) => hub.name === parsed.defaultHub);
      if (match) return match.url;
    }
    if (parsed.legacyHub) return parsed.legacyHub;
    if (parsed.hubs[0]) return parsed.hubs[0].url;
  }
  const local = yield* readLocalDaemonInfo(fs, path, environment);
  return local?.hubUrl ?? null;
});

const withOptionalBearer = (request: HttpClientRequest.HttpClientRequest, token: string | null) =>
  token ? HttpClientRequest.bearerToken(request, token) : request;

const parseErrorResponse = (status: number, body: string): FarmClient.FarmHttpResponseError => {
  const decoded = decodeApiErrorBody(body);
  const errorBody = Option.isSome(decoded) ? decoded.value : undefined;
  const baseReason =
    errorBody?.error?.trim() ||
    (errorBody && "message" in errorBody ? errorBody.message?.trim() : undefined) ||
    body.trim() ||
    `HTTP ${status}`;
  const extraReasons =
    errorBody && "reasons" in errorBody && errorBody.reasons && errorBody.reasons.length > 0
      ? errorBody.reasons.join("; ")
      : undefined;
  const extraDetails =
    errorBody && "details" in errorBody && errorBody.details?.trim()
      ? errorBody.details.trim()
      : undefined;
  const rawReason = [baseReason, extraReasons, extraDetails].filter(Boolean).join(": ");
  const hint = errorBody?.hint ? truncate(errorBody.hint, 400) : undefined;
  return new FarmClient.FarmHttpResponseError({
    status,
    code: errorBody?.code ?? clientCodeForStatus(status),
    error: truncate(rawReason, 1_200),
    ...(hint !== undefined ? { hint } : {}),
  });
};

// Untraced: callers own the operation span for each hub request.
const executeFarmJson = Effect.fnUntraced(
  function* (
    http: HttpClient.HttpClient,
    request: HttpClientRequest.HttpClientRequest,
    _timeout?: Duration.Input,
  ) {
    const response = yield* http.execute(request);
    if (response.status >= 200 && response.status < 300) {
      return yield* response.json;
    }
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    return yield* parseErrorResponse(response.status, body);
  },
  Effect.scoped,
  (effect, _http, _request, timeout?: Duration.Input) =>
    Effect.timeout(effect, timeout ?? REQUEST_TIMEOUT),
);

// Untraced: discoverFarmHubs owns the operation span.
const probeHealth = Effect.fnUntraced(
  function* (http: HttpClient.HttpClient, hubUrl: string) {
    const response = yield* http.execute(HttpClientRequest.get(`${hubUrl}/healthz`));
    if (response.status < 200 || response.status >= 300) return null;
    const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const parsed = decodeHealthJson(text);
    if (Option.isSome(parsed)) {
      return parsed.value.ok === false ? null : { version: parsed.value.version ?? undefined };
    }
    return text.trim().toLowerCase() === "ok" ? { version: undefined } : null;
  },
  Effect.scoped,
  Effect.timeout(PROBE_TIMEOUT),
  Effect.orElseSucceed(() => null),
);

const describeHttpStatus = (
  status: number,
  reason: string,
  hint: string | undefined,
  hubUrl: string,
  ownerLabel: string,
  hasToken: boolean,
): string => {
  if (status === 401 || status === 403) {
    return hasToken
      ? `The Device Farm hub refused the bearer token for ${ownerLabel}.`
      : `The Device Farm hub at ${hubUrl} requires authentication. Connect over Tailscale or add a bearer token in Settings.`;
  }
  const boundedReason = truncate(reason, 300);
  const boundedHint = hint ? truncate(hint, 200) : undefined;
  const detail = boundedHint ? `${boundedReason} ${boundedHint}` : boundedReason;
  if (status === 409) {
    return detail;
  }
  if (status >= 500 && boundedReason && boundedReason !== `HTTP ${status}`) {
    return `The Device Farm hub could not complete the request: ${detail}`;
  }
  return `The Device Farm hub at ${hubUrl} answered HTTP ${status}${boundedReason && boundedReason !== `HTTP ${status}` ? `: ${boundedReason}` : ""}.`;
};

export interface FarmLeaseFailureInfo {
  readonly status?: number | undefined;
  readonly code: string;
  readonly message: string;
  readonly hint?: string | undefined;
  readonly retryable: boolean;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const recoveryHintForLeaseFailure = (
  status: number | undefined,
  code: string,
  hubHint: string | undefined,
): string | undefined => {
  const normalizedCode = code.toUpperCase();
  if (
    normalizedCode === "NONE_FREE" ||
    normalizedCode === "POOL_BUSY" ||
    (status === 503 && normalizedCode !== "QUEUE_TIMEOUT")
  ) {
    return hubHint
      ? `${hubHint} Retry with farm.wait (e.g. wait: 60) to queue until a device is free.`
      : "All matching devices are currently busy. Retry with farm.wait (e.g. wait: 60) to queue until a device is free, or broaden model/os filters.";
  }
  if (
    normalizedCode === "QUEUE_TIMEOUT" ||
    (status === 504 &&
      normalizedCode !== "IOS_DIAG_TIMEOUT" &&
      normalizedCode !== "SCREENSHOT_TIMEOUT" &&
      normalizedCode !== "LOGS_TIMEOUT")
  ) {
    return (
      hubHint ??
      "Timed out waiting in the Device Farm queue. Increase farm.wait or try another model or platform."
    );
  }
  if (
    normalizedCode === "NO_MATCHING_DEVICE" ||
    normalizedCode === "DEVICE_NOT_FOUND" ||
    status === 409
  ) {
    return (
      hubHint ??
      "Check device.list() for available models and OS versions on this farm, or relax farm filters."
    );
  }
  if (normalizedCode === "LIMIT_REACHED" || status === 429) {
    return (
      hubHint ??
      "Lease limit reached. Close an unused device with device.close() before opening another."
    );
  }
  return hubHint;
};

/** Extracts structured Device Farm lease rejection details from a hub error or `DeviceBootError`. */
export const classifyFarmLeaseFailure = (cause: unknown): FarmLeaseFailureInfo | undefined => {
  const unwrapped =
    isRecord(cause) && cause._tag === "DeviceBootError" && "cause" in cause ? cause.cause : cause;
  if (Cause.isTimeoutError(unwrapped)) {
    return {
      status: 504,
      code: "QUEUE_TIMEOUT",
      message: "Timed out waiting for the Device Farm hub to allocate a lease.",
      hint: "Increase farm.wait or retry once a matching device is available.",
      retryable: true,
    };
  }
  if (FarmClient.isFarmHttpError(unwrapped)) {
    const status = FarmClient.farmErrorStatus(unwrapped);
    const code = unwrapped.code;
    const hint = recoveryHintForLeaseFailure(status, code, unwrapped.hint);
    return {
      status,
      code,
      message: unwrapped.error,
      ...(hint ? { hint } : {}),
      retryable:
        status === 503 ||
        status === 504 ||
        status === 429 ||
        status === 502 ||
        code === "NONE_FREE",
    };
  }
  if (isFarmHttpResponseError(unwrapped)) {
    const status = unwrapped.status;
    const code = unwrapped.code;
    const hint = recoveryHintForLeaseFailure(status, code, unwrapped.hint);
    return {
      status,
      code,
      message: unwrapped.error,
      ...(hint ? { hint } : {}),
      retryable:
        status === 503 ||
        status === 504 ||
        status === 429 ||
        status === 502 ||
        code === "NONE_FREE",
    };
  }
  if (isFarmTransportError(unwrapped)) {
    return {
      code: "TRANSPORT_ERROR",
      message: unwrapped.message,
      hint: "Verify the Device Farm hub is reachable and retry.",
      retryable: true,
    };
  }
  return undefined;
};

const formatLeaseFailureDiagnostics = (
  cause: unknown,
  hubUrl: string,
  ownerLabel: string,
  hasToken: boolean,
): {
  readonly reason: "disk_space" | "timeout" | "launch_failed";
  readonly diagnostics: string;
} => {
  const info = classifyFarmLeaseFailure(cause);
  if (info && info.status !== 401 && info.status !== 403 && info.code !== "TRANSPORT_ERROR") {
    const normalizedCode = info.code.toUpperCase();
    const reason =
      normalizedCode === "QUEUE_TIMEOUT" || normalizedCode === "TIMEOUT" || info.status === 504
        ? ("timeout" as const)
        : /no space left|disk space/i.test(info.message)
          ? ("disk_space" as const)
          : ("launch_failed" as const);
    const tag =
      info.status !== undefined ? `[${info.code} / HTTP ${info.status}]` : `[${info.code}]`;
    const parts = [`${tag} ${info.message}`, ...(info.hint ? [`Hint: ${info.hint}`] : [])];
    return { reason, diagnostics: truncate(parts.join("\n"), 1_997) };
  }
  const fallback = describeHubFailure(cause, hubUrl, ownerLabel, hasToken);
  return {
    reason: Cause.isTimeoutError(cause) ? "timeout" : "launch_failed",
    diagnostics: truncate(fallback, 1_997),
  };
};

const isTransientRenewError = (cause: unknown): boolean => {
  if (Cause.isTimeoutError(cause) || isFarmTransportError(cause)) return true;
  if (FarmClient.isFarmHttpError(cause)) {
    const status = FarmClient.farmErrorStatus(cause);
    return status >= 500 || status === 429;
  }
  if (isFarmHttpResponseError(cause)) {
    return cause.status >= 500 || cause.status === 429;
  }
  if (HttpClientError.isHttpClientError(cause)) {
    if (cause.reason._tag === "TransportError") return true;
    if (cause.reason._tag === "StatusCodeError") {
      const status = cause.reason.response.status;
      return status >= 500 || status === 429;
    }
  }
  return false;
};

const parseMinOs = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const match = /\d+/.exec(raw.trim());
  if (!match) return undefined;
  const value = Number.parseInt(match[0], 10);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

const sha256Hex = (bytes: Uint8Array): Effect.Effect<string, DeviceOperationError> =>
  Effect.tryPromise({
    try: async () => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    },
    catch: (cause) =>
      new DeviceOperationError({ operation: "install app", reason: "command_failed", cause }),
  });

const packTarGz = (
  parentDir: string,
  entryName: string,
  archivePath: string,
): Effect.Effect<void, DeviceOperationError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<void>((resolve, reject) => {
        NodeChildProcess.execFile(
          "tar",
          ["-czf", archivePath, "-C", parentDir, entryName],
          { timeout: 60_000 },
          (error) => (error ? reject(error) : resolve()),
        );
      }),
    catch: (cause) =>
      new DeviceOperationError({ operation: "install app", reason: "command_failed", cause }),
  });

/** Formats a hub failure into bounded, actionable text for Settings and the Device panel. */
export const describeHubFailure = (
  cause: unknown,
  hubUrl: string,
  ownerLabel: string,
  hasToken: boolean,
): string => {
  if (Cause.isTimeoutError(cause)) return `Could not reach the Device Farm hub at ${hubUrl}.`;
  if (FarmClient.isFarmHttpError(cause)) {
    return describeHttpStatus(
      FarmClient.farmErrorStatus(cause),
      cause.error,
      cause.hint,
      hubUrl,
      ownerLabel,
      hasToken,
    );
  }
  if (isFarmHttpResponseError(cause)) {
    return describeHttpStatus(cause.status, cause.error, cause.hint, hubUrl, ownerLabel, hasToken);
  }
  if (isFarmTransportError(cause)) {
    if (cause.cause !== undefined && cause.cause !== cause) {
      return describeHubFailure(cause.cause, hubUrl, ownerLabel, hasToken);
    }
    return `Could not reach the Device Farm hub at ${hubUrl}.`;
  }
  if (isFarmConfigError(cause)) {
    return describeHttpStatus(400, cause.reason, cause.hint, hubUrl, ownerLabel, hasToken);
  }
  if (HttpClientError.isHttpClientError(cause)) {
    if (cause.reason._tag === "TransportError") {
      return `Could not reach the Device Farm hub at ${hubUrl}.`;
    }
    if (cause.reason._tag === "StatusCodeError") {
      const status = cause.reason.response.status;
      if (status === 401 || status === 403) {
        return hasToken
          ? `The Device Farm hub refused the bearer token for ${ownerLabel}.`
          : `The Device Farm hub at ${hubUrl} requires authentication. Connect over Tailscale or add a bearer token in Settings.`;
      }
      return `The Device Farm hub at ${hubUrl} answered HTTP ${status}.`;
    }
  }
  return `The Device Farm hub at ${hubUrl} sent an answer Onicode could not read.`;
};

interface FarmLimitsInput {
  readonly max_leases?: number | null | undefined;
  readonly default_minutes?: number | null | undefined;
  readonly max_minutes?: number | null | undefined;
  readonly max_concurrent_leases?: number | null | undefined;
  readonly default_lease_minutes?: number | null | undefined;
  readonly max_lease_minutes?: number | null | undefined;
}

const toFarmLimits = (wire: FarmLimitsInput | null | undefined): DeviceFarmLimits | undefined => {
  if (!wire) return undefined;
  const rawDefault = wire.default_minutes ?? wire.default_lease_minutes ?? undefined;
  const rawMax = wire.max_minutes ?? wire.max_lease_minutes ?? undefined;
  const rawMaxLeases = wire.max_leases ?? wire.max_concurrent_leases ?? undefined;
  const defaultLeaseMinutes =
    rawDefault !== undefined && rawDefault > 0 ? Math.trunc(rawDefault) : undefined;
  const maxLeaseMinutes = rawMax !== undefined && rawMax > 0 ? Math.trunc(rawMax) : undefined;
  const maxConcurrentLeases =
    rawMaxLeases !== undefined && rawMaxLeases > 0 && rawMaxLeases < UNLIMITED_LEASE_THRESHOLD
      ? Math.trunc(rawMaxLeases)
      : undefined;
  if (
    defaultLeaseMinutes === undefined &&
    maxLeaseMinutes === undefined &&
    maxConcurrentLeases === undefined
  ) {
    return undefined;
  }
  return {
    ...(defaultLeaseMinutes !== undefined ? { defaultLeaseMinutes } : {}),
    ...(maxLeaseMinutes !== undefined ? { maxLeaseMinutes } : {}),
    ...(maxConcurrentLeases !== undefined ? { maxConcurrentLeases } : {}),
  };
};

const formatPlatformVersion = (
  platform: DevicePlatform,
  raw: string | null | undefined,
): string => {
  const prefix = platform === "ios" ? "iOS" : "Android";
  const trimmed = raw?.trim();
  if (!trimmed) return prefix;
  if (/^(ios|android)\b/i.test(trimmed)) return trimmed;
  return `${prefix} ${trimmed}`;
};

const toIsoExpiry = (raw: number | string | null | undefined): string | undefined => {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1_000_000_000_000 ? raw : raw * 1000;
    return Option.getOrUndefined(Option.map(DateTime.make(ms), DateTime.formatIso));
  }
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return undefined;
};

interface FarmDeviceNameInput {
  readonly id: string;
  readonly name?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly serial?: string | null | undefined;
}

const baseDeviceName = (device: Pick<FarmDeviceNameInput, "id" | "name" | "model">): string => {
  const name = device.name?.trim();
  const model = device.model?.trim();
  if (name && !GENERIC_DEVICE_NAMES.has(name.toLowerCase())) return name;
  if (model) return model;
  return name || device.id;
};

/**
 * Formats display names for a hub's devices, preferring `model` over generic `"iPhone"` names
 * and appending a short serial suffix when multiple devices share the same display name.
 */
export const formatFarmDeviceNames = (
  devices: ReadonlyArray<FarmDeviceNameInput>,
): ReadonlyMap<string, string> => {
  const counts = new Map<string, number>();
  const bases = new Map<string, string>();
  for (const device of devices) {
    const base = baseDeviceName(device);
    bases.set(device.id, base);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const names = new Map<string, string>();
  for (const device of devices) {
    const base = bases.get(device.id) ?? device.id;
    if ((counts.get(base) ?? 0) > 1) {
      const disambiguator = (device.serial?.trim() || device.id).slice(-4);
      names.set(device.id, `${base} · ${disambiguator}`);
    } else {
      names.set(device.id, base);
    }
  }
  return names;
};

const parseScreenshotParams = (rawUrl: string) => {
  const url = new URL(rawUrl);
  const rawFormat = url.searchParams.get("format");
  const format = rawFormat === "jpeg" || rawFormat === "jpg" ? rawFormat : ("png" as const);
  const queryToken = url.searchParams.get("token") ?? undefined;
  return { format, queryToken };
};

/** Checks caller identity, version, fleet counts, and lease limits against a Device Farm hub. */
export const farmIdentity = Effect.fn("FarmDeviceHost.identity")(function* (
  hubUrl: string,
  token: string | null,
) {
  const http = yield* HttpClient.HttpClient;
  const base = normalizeHubUrl(hubUrl);
  if (!base) {
    return yield* new FarmClient.FarmConfigError({
      reason: `Invalid Device Farm hub URL: ${hubUrl}`,
    });
  }

  const whoami = yield* executeFarmJson(
    http,
    withOptionalBearer(HttpClientRequest.get(`${base}/v1/whoami`), token),
  ).pipe(
    Effect.flatMap(decodeWhoAmI),
    Effect.map((info) => ({
      signedInAs: info.principal,
      role: info.role ?? (info.admin ? "admin" : (info.kind ?? undefined)),
      authMethod: info.auth ?? (token ? "token" : "tailscale"),
      hubVersion: info.version ?? undefined,
      limits: toFarmLimits(info.limits),
    })),
    Effect.catchIf(
      (cause) => isFarmClientError(cause) && FarmClient.isNotFoundError(cause),
      () =>
        executeFarmJson(
          http,
          withOptionalBearer(HttpClientRequest.get(`${base}/v1/identity`), token),
        ).pipe(
          Effect.flatMap(decodeIdentityFallback),
          Effect.map((info) => ({
            signedInAs: info.principal ?? info.name,
            role: info.role ?? (info.admin ? "admin" : undefined),
            authMethod: token ? "token" : "tailscale",
            hubVersion: undefined,
            limits: toFarmLimits(info.limits),
          })),
        ),
    ),
  );

  const [statusOpt, devicesOpt] = yield* Effect.all(
    [
      executeFarmJson(
        http,
        withOptionalBearer(HttpClientRequest.get(`${base}/v1/status`), token),
        PROBE_TIMEOUT,
      ).pipe(Effect.flatMap(decodeStatus), Effect.option),
      executeFarmJson(
        http,
        withOptionalBearer(HttpClientRequest.get(`${base}/v1/devices`), token),
        PROBE_TIMEOUT,
      ).pipe(Effect.flatMap(decodeDeviceList), Effect.option),
    ],
    { concurrency: 2 },
  );

  const status = Option.getOrUndefined(statusOpt);
  const devices = Option.getOrUndefined(devicesOpt);
  const onlineDevices = devices?.filter((d) => d.online !== false && d.disabled !== true);
  const agents = status?.agents;

  return {
    hubUrl: base,
    signedInAs: whoami.signedInAs,
    ...(whoami.role ? { role: whoami.role } : {}),
    ...(whoami.authMethod ? { authMethod: whoami.authMethod } : {}),
    ...((status?.version ?? whoami.hubVersion)
      ? { hubVersion: (status?.version ?? whoami.hubVersion)! }
      : {}),
    ...(devices !== undefined ? { deviceCount: devices.length } : {}),
    ...(onlineDevices !== undefined ? { onlineDeviceCount: onlineDevices.length } : {}),
    ...(agents !== undefined
      ? {
          agentCount: agents.length,
          onlineAgentCount: agents.filter((agent) => !agent.drained).length,
        }
      : {}),
    ...(whoami.limits ? { limits: whoami.limits } : {}),
  };
});

/**
 * Discovers Device Farm hubs configured on this server (`FARM_HUB`, `~/.config/farm/config.toml`,
 * and `~/.farm/local.url`) and probes reachability without exposing plaintext tokens.
 */
export const discoverFarmHubs = Effect.fn("FarmDeviceHost.discoverHubs")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const candidates: Array<{
    readonly name: string;
    readonly hubUrl: string;
    readonly source: "env" | "config" | "local";
    readonly token: string | null;
    readonly isDefault: boolean;
  }> = [];
  const seenOrigins = new Set<string>();

  const pushCandidate = (candidate: (typeof candidates)[number]) => {
    const origin = normalizedHttpOrigin(candidate.hubUrl);
    if (!origin || seenOrigins.has(origin)) return;
    seenOrigins.add(origin);
    candidates.push(candidate);
  };

  const envHub = normalizeHubUrl(environment.FARM_HUB);
  if (envHub) {
    pushCandidate({
      name: "FARM_HUB",
      hubUrl: envHub,
      source: "env",
      token: Url.nonEmptyTrimmed(environment.FARM_TOKEN) ?? null,
      isDefault: true,
    });
  }

  const parsed = yield* readFarmConfigFile(fs, path, environment);
  if (parsed) {
    const ordered = [...parsed.hubs].sort((a, b) =>
      a.name === parsed.defaultHub ? -1 : b.name === parsed.defaultHub ? 1 : 0,
    );
    for (const entry of ordered) {
      let token = entry.token ?? null;
      if (!token && entry.tokenFile) {
        token = yield* readTrimmedFile(fs, expandHome(entry.tokenFile, environment, path));
      }
      pushCandidate({
        name: entry.name,
        hubUrl: entry.url,
        source: "config",
        token,
        isDefault:
          !envHub && (parsed.defaultHub ? entry.name === parsed.defaultHub : ordered[0] === entry),
      });
    }
    if (parsed.legacyHub) {
      let token = parsed.legacyToken ?? null;
      if (!token && parsed.legacyTokenFile) {
        token = yield* readTrimmedFile(fs, expandHome(parsed.legacyTokenFile, environment, path));
      }
      pushCandidate({
        name: "default",
        hubUrl: parsed.legacyHub,
        source: "config",
        token,
        isDefault: !envHub && ordered.length === 0,
      });
    }
  }

  const local = yield* readLocalDaemonInfo(fs, path, environment);
  if (local) {
    pushCandidate({
      name: "local",
      hubUrl: local.hubUrl,
      source: "local",
      token: local.token,
      isDefault: candidates.length === 0,
    });
  }

  const probed = yield* Effect.forEach(
    candidates,
    (candidate) =>
      Effect.gen(function* () {
        const health = yield* probeHealth(http, candidate.hubUrl);
        const reachable = health !== null;
        const devicesOpt = reachable
          ? yield* executeFarmJson(
              http,
              withOptionalBearer(
                HttpClientRequest.get(`${candidate.hubUrl}/v1/devices`),
                candidate.token,
              ),
              PROBE_TIMEOUT,
            ).pipe(Effect.flatMap(decodeDeviceList), Effect.option)
          : Option.none();
        return {
          name: candidate.name,
          hubUrl: candidate.hubUrl,
          source: candidate.source,
          hasToken: candidate.token !== null,
          isDefault: candidate.isDefault,
          reachable,
          ...(health?.version ? { hubVersion: health.version } : {}),
          ...(Option.isSome(devicesOpt)
            ? {
                deviceCount: devicesOpt.value.filter(
                  (d) => d.online !== false && d.disabled !== true,
                ).length,
              }
            : {}),
        } satisfies DeviceFarmDiscoveredHub;
      }),
    { concurrency: 4 },
  );

  return { hubs: probed };
});

export const make = Effect.fn("FarmDeviceHost.make")(function* (
  config: FarmDeviceHostConfig,
  /** Current saved settings for this host, which may be newer than `config`. */
  savedConfig: Effect.Effect<FarmDeviceHostConfig | undefined, ServerSettingsError>,
  /** Invoked when hub SSE events or lease expiry invalidate the current device list. */
  onChange?: Effect.Effect<void>,
) {
  const http = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const secrets = yield* SecretResolver.SecretResolver;
  const fsServices = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const hostId = config.id;
  const hub = normalizeHubUrl(config.hubUrl) ?? config.hubUrl.replace(/\/+$/, "");
  const leases = new Map<string, Lease>();
  const templates = new Map<string, FarmCatalogTemplate>();
  let starting = 0;
  let stops = 0;
  const slotLock = yield* Semaphore.make(1);
  const keepAlive = yield* FiberMap.make<string>();
  const watchers = yield* FiberMap.make<string>();

  let platforms: ReadonlyArray<DevicePlatformAvailability> = [];
  let hubVersion: string | undefined;
  let queueWaiting: number | undefined;
  let agents: ReadonlyArray<DeviceFarmAgentSummary> | undefined;
  let ready: DeviceHost.DeviceHostReady | null = null;
  let sseConnected = false;
  let sseSynced = false;
  let fleetGeneration = 0;
  let cachedFleet: {
    readonly devices: ReadonlyArray<DeviceHost.HostDevice>;
    readonly fetchedAtMs: number;
    readonly generation: number;
  } | null = null;
  let inFlightFleet: {
    readonly deferred: Deferred.Deferred<
      ReadonlyArray<DeviceHost.HostDevice>,
      DeviceHostUnavailableError | "peer_interrupted"
    >;
    readonly generation: number;
  } | null = null;
  let cachedClient: {
    readonly token: string | null;
    readonly client: FarmClient.FarmClientShape;
  } | null = null;

  const invalidateFleetCache = () => {
    fleetGeneration += 1;
    sseSynced = false;
  };

  const leaseToHostDevice = (lease: Lease): DeviceHost.HostDevice => ({
    id: lease.leaseId,
    platform: lease.platform,
    name: lease.name,
    version: lease.version,
    booted: true,
    physical: lease.physical,
    farm: {
      deviceId: lease.farmDeviceId,
      ...(lease.driver ? { driver: lease.driver } : {}),
      ...(lease.agentId ? { agentId: lease.agentId } : {}),
      ...(lease.model ? { model: lease.model } : {}),
      state: "leased",
      leaseId: lease.leaseId,
      ...(lease.expiresAt ? { leaseExpiresAt: lease.expiresAt } : {}),
      agentDevice: lease.agentDevice,
      stream: lease.stream,
      mjpeg: lease.mjpeg,
      screenshot: lease.screenshot,
    },
  });

  const touchLeaseRecord = (lease: Lease) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        lease.lastActivityMs = now;
      }),
    );

  const findLeaseByAnyId = (deviceId: string): Lease | undefined => {
    const direct = leases.get(deviceId);
    if (direct) return direct;
    for (const candidate of leases.values()) {
      if (candidate.farmDeviceId === deviceId) return candidate;
    }
    return undefined;
  };

  const unavailable = (reason: string, cause?: unknown) =>
    new DeviceHostUnavailableError({
      hostId,
      hostLabel: config.label,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });

  const notifyChange = onChange ? onChange.pipe(Effect.ignore) : Effect.void;

  // Untraced: callers own the operation span for each hub call.
  const clientFor = Effect.fnUntraced(function* (token: string | null) {
    if (cachedClient && cachedClient.token === token) return cachedClient.client;
    const client = yield* FarmClient.makeFarmClient({
      baseUrl: hub,
      ...(token ? { token } : {}),
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
    cachedClient = { token, client };
    return client;
  });

  const currentToken = savedConfig.pipe(
    Effect.flatMap((saved) =>
      resolveFarmToken(secrets, hub, saved, environment).pipe(Effect.provide(fsServices)),
    ),
    Effect.map((resolved) => resolved?.token ?? null),
    Effect.mapError((error) => unavailable(error.message, error)),
  );

  const leaseBearerForUrl = (lease: Lease, targetUrl: string): string | null => {
    if (lease.agentDeviceToken) return lease.agentDeviceToken;
    return lease.authToken && sameOrigin(hub, targetUrl) ? lease.authToken : null;
  };

  const leaseHeaders = (lease: Lease, targetUrl: string): Readonly<Record<string, string>> => {
    const bearer = leaseBearerForUrl(lease, targetUrl);
    return bearer ? { authorization: `Bearer ${bearer}` } : {};
  };

  const forget = (lease: Lease) =>
    Effect.sync(() => {
      leases.delete(lease.leaseId);
      invalidateFleetCache();
    });

  const release = Effect.fn("FarmDeviceHost.release")(function* (lease: Lease) {
    const result = yield* clientFor(lease.authToken).pipe(
      Effect.flatMap((client) => client.releaseLease(lease.leaseId, { stop: lease.stopOnRelease })),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.as("ok" as const),
      Effect.catchIf(
        (cause) =>
          isFarmClientError(cause) &&
          (FarmClient.isNotFoundError(cause) || FarmClient.isGoneError(cause)),
        () => Effect.succeed("expired" as const),
      ),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not release Device Farm lease", {
          hostId,
          leaseId: lease.leaseId,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => "failed" as const),
    );
    yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
      action: "release",
      outcome: result,
      platform: lease.platform,
      physical: lease.physical,
    });
    yield* forget(lease);
  });

  const renewLoop = Effect.fn("FarmDeviceHost.renewLoop")(function* (lease: Lease) {
    const openedAtMs = lease.lastActivityMs;
    const baseBudgetMinutes = Math.min(config.maxLeaseMinutes, Math.max(1, lease.requestedMinutes));
    const hardCapMinutes = Math.max(
      config.maxLeaseMinutes,
      Math.min(config.maxLeaseMinutes * 2, HARD_MAX_ACTIVE_LEASE_MINUTES),
    );
    const hardDeadlineMs = openedAtMs + Duration.toMillis(Duration.minutes(hardCapMinutes));
    let deadline = Math.min(
      hardDeadlineMs,
      openedAtMs + Duration.toMillis(Duration.minutes(baseBudgetMinutes)),
    );
    const extendMinutes = Math.max(5, Math.min(config.maxLeaseMinutes, RENEW_EXTENSION_MINUTES));
    const attemptRenew = () =>
      executeFarmJson(
        http,
        withOptionalBearer(
          HttpClientRequest.post(
            `${hub}/v1/leases/${encodeURIComponent(lease.leaseId)}/renew`,
          ).pipe(HttpClientRequest.bodyJsonUnsafe({ minutes: extendMinutes })),
          lease.authToken,
        ),
      ).pipe(Effect.result);

    while (true) {
      let now = yield* Clock.currentTimeMillis;
      const left = deadline - now;
      if (left > 0) {
        yield* Effect.sleep(Duration.millis(Math.min(left, Duration.toMillis(RENEW_INTERVAL))));
        now = yield* Clock.currentTimeMillis;
      }
      if (!leases.has(lease.leaseId)) return;
      if (now >= deadline) {
        if (
          now < hardDeadlineMs &&
          lease.lastActivityMs > openedAtMs &&
          now - lease.lastActivityMs < LEASE_ACTIVE_WINDOW_MS
        ) {
          deadline = Math.min(
            hardDeadlineMs,
            now + Duration.toMillis(Duration.minutes(extendMinutes)),
          );
        } else {
          break;
        }
      }

      let renewed = yield* attemptRenew();
      for (
        let retryIndex = 0;
        renewed._tag === "Failure" && retryIndex < RENEW_RETRY_DELAYS_MS.length;
        retryIndex++
      ) {
        const error = renewed.failure;
        if (
          isFarmClientError(error) &&
          (FarmClient.isNotFoundError(error) || FarmClient.isGoneError(error))
        ) {
          break;
        }
        if (!isTransientRenewError(error)) break;
        yield* Effect.sleep(Duration.millis(RENEW_RETRY_DELAYS_MS[retryIndex]!));
        if (!leases.has(lease.leaseId)) return;
        renewed = yield* attemptRenew();
      }

      if (renewed._tag === "Success") {
        const parsed = decodeLeaseOption(renewed.success);
        if (Option.isSome(parsed)) {
          lease.expiresAt = toIsoExpiry(parsed.value.expires_at) ?? lease.expiresAt;
        }
        yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
          action: "renew",
          outcome: "ok",
          platform: lease.platform,
          physical: lease.physical,
        });
        continue;
      }
      const error = renewed.failure;
      if (
        isFarmClientError(error) &&
        (FarmClient.isNotFoundError(error) || FarmClient.isGoneError(error))
      ) {
        yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
          action: "ended",
          outcome: "expired",
          platform: lease.platform,
          physical: lease.physical,
        });
        yield* forget(lease);
        yield* notifyChange;
        return;
      }
      yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
        action: "renew",
        outcome: "failed",
        platform: lease.platform,
        physical: lease.physical,
      });
      yield* Effect.logWarning("Could not renew Device Farm lease", {
        hostId,
        leaseId: lease.leaseId,
        error,
      });
    }
    yield* Effect.logInfo("Releasing Device Farm lease at its maximum age", {
      hostId,
      leaseId: lease.leaseId,
    });
    yield* release(lease);
    yield* notifyChange;
  });

  // Untraced: called only inside handleSseEvent which owns the span.
  const handleLeaseChange = Effect.fnUntraced(function* (
    leaseId: string | undefined,
    action: string | undefined,
  ) {
    if (leaseId) {
      const normalizedAction = action?.trim().toLowerCase() ?? "";
      const lease = leases.get(leaseId);
      if (lease && TERMINAL_LEASE_ACTIONS.has(normalizedAction)) {
        yield* FiberMap.remove(keepAlive, lease.leaseId);
        yield* forget(lease);
        yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
          action: "ended",
          outcome: "expired",
          platform: lease.platform,
          physical: lease.physical,
        });
      }
    }
    invalidateFleetCache();
    yield* notifyChange;
  });

  const handleSseEvent = Effect.fn("FarmDeviceHost.handleSseEvent")(function* (ev: Sse.Event) {
    if (ev.event === HUB_EVENT_LAGGED) {
      invalidateFleetCache();
      yield* notifyChange;
      return;
    }
    const typed = decodeHubEventJson(ev.data);
    if (Option.isSome(typed)) {
      switch (typed.value.type) {
        case "lease_changed":
          yield* handleLeaseChange(typed.value.lease_id, typed.value.action);
          return;
        case "device_changed":
        case "agent_changed":
        case "queue_changed":
          invalidateFleetCache();
          yield* notifyChange;
          return;
        case "audit_added":
          return;
      }
    }
    if (ev.event === "lease_changed") {
      const legacy = decodeLegacyLeaseChangedEvent(ev.data);
      yield* handleLeaseChange(
        Option.isSome(legacy) ? legacy.value.lease_id : undefined,
        Option.isSome(legacy) ? legacy.value.action : undefined,
      );
      return;
    }
    if (
      ev.event === "device_changed" ||
      ev.event === "agent_changed" ||
      ev.event === "queue_changed"
    ) {
      invalidateFleetCache();
      yield* notifyChange;
    }
  });

  const watchEvents = Effect.fn("FarmDeviceHost.watchEvents")(function* () {
    let backoffMs = 2_000;
    let connectedOnce = false;
    let lastEventId: string | undefined;
    const streamClient = HttpClient.withScope(http);
    while (true) {
      const startedAt = yield* Clock.currentTimeMillis;
      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          const token = yield* currentToken;
          let req = withOptionalBearer(
            HttpClientRequest.get(`${hub}/v1/events`).pipe(
              HttpClientRequest.accept("text/event-stream"),
            ),
            token,
          );
          if (lastEventId !== undefined) {
            req = HttpClientRequest.setHeader(req, "Last-Event-ID", lastEventId);
          }
          const response = yield* streamClient
            .execute(req)
            .pipe(Effect.timeout(SSE_CONNECT_TIMEOUT));
          if (response.status === 401 || response.status === 403) {
            return "auth_failed" as const;
          }
          if (response.status < 200 || response.status >= 300) {
            return "retry" as const;
          }
          sseConnected = true;
          if (connectedOnce) {
            invalidateFleetCache();
            yield* notifyChange;
          } else if (cachedFleet !== null && cachedFleet.generation === fleetGeneration) {
            sseSynced = true;
          }
          connectedOnce = true;
          const emitted: Array<Sse.Event> = [];
          const parser = Sse.makeParser((ev) => {
            if (ev._tag === "Event") {
              emitted.push(ev);
            }
          });
          // Untraced: per-chunk SSE framing inside the watchEvents loop.
          const processChunk = Effect.fnUntraced(function* (chunk: string) {
            const err = parser.feed(chunk);
            const events = emitted.splice(0, emitted.length);
            for (const ev of events) {
              if (ev.id !== undefined) lastEventId = ev.id;
              yield* handleSseEvent(ev);
            }
            if (err !== undefined) return yield* err;
          });
          yield* response.stream.pipe(Stream.decodeText(), Stream.runForEach(processChunk));
          return "retry" as const;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              sseConnected = false;
              sseSynced = false;
            }),
          ),
        ),
      ).pipe(Effect.orElseSucceed(() => "retry" as const));

      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      if (elapsed > 5_000) backoffMs = 2_000;
      const waitMs = outcome === "auth_failed" ? 60_000 : backoffMs;
      backoffMs = Math.min(backoffMs * 2, 30_000);
      yield* Effect.sleep(Duration.millis(waitMs));
    }
  });

  const fetchFleetFromHub = Effect.fn("FarmDeviceHost.fetchFleetFromHub")(
    function* () {
      const token = yield* currentToken;
      // Snapshot active lease IDs before fetching so a concurrent openLease() cannot be
      // falsely dropped by an older /v1/devices response.
      const leasesBeforeFetch = new Set(leases.keys());
      const [rawDevices, statusOpt] = yield* Effect.all(
        [
          executeFarmJson(
            http,
            withOptionalBearer(HttpClientRequest.get(`${hub}/v1/devices`), token),
          ).pipe(
            Effect.flatMap(decodeDeviceList),
            Effect.mapError((cause) =>
              unavailable(describeHubFailure(cause, hub, config.label, token !== null), cause),
            ),
          ),
          executeFarmJson(
            http,
            withOptionalBearer(HttpClientRequest.get(`${hub}/v1/status`), token),
            PROBE_TIMEOUT,
          ).pipe(Effect.flatMap(decodeStatus), Effect.option),
        ],
        { concurrency: 2 },
      );

      const status = Option.getOrUndefined(statusOpt);
      hubVersion = status?.version ?? hubVersion;
      queueWaiting = status?.queue;

      const drainedAgents = new Set(
        (status?.agents ?? []).filter((agent) => agent.drained === true).map((agent) => agent.id),
      );
      const agentCounts = new Map<string, { total: number; online: number }>();
      for (const device of rawDevices) {
        if (!device.agent) continue;
        const entry = agentCounts.get(device.agent) ?? { total: 0, online: 0 };
        entry.total += 1;
        if (device.online !== false && device.disabled !== true) entry.online += 1;
        agentCounts.set(device.agent, entry);
      }
      if (status?.agents) {
        agents = status.agents.map((agent) => {
          const counts = agentCounts.get(agent.id) ?? { total: 0, online: 0 };
          return {
            id: agent.id,
            online: true,
            ...(agent.drained ? { draining: true } : {}),
            deviceCount: counts.total,
            onlineDeviceCount: counts.online,
          };
        });
      }

      const rawById = new Map(rawDevices.map((device) => [device.id, device]));
      for (const leaseId of leasesBeforeFetch) {
        const lease = leases.get(leaseId);
        if (!lease) continue;
        const current = rawById.get(lease.farmDeviceId);
        if (!current || current.lease_id !== lease.leaseId) {
          yield* FiberMap.remove(keepAlive, lease.leaseId);
          leases.delete(lease.leaseId);
          yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
            action: "ended",
            outcome: "expired",
            platform: lease.platform,
            physical: lease.physical,
          });
        }
      }

      const displayNames = formatFarmDeviceNames(rawDevices);
      const available: Array<DeviceHost.HostDevice> = [];
      const seenPlatformsOnline = new Set<DevicePlatform>();
      const idlePlatforms = new Set<DevicePlatform>();
      const leasedByOthersPlatforms = new Set<DevicePlatform>();

      for (const device of rawDevices) {
        if (device.platform !== "ios" && device.platform !== "android") continue;
        const platform: DevicePlatform = device.platform;
        if (device.online === false || device.disabled === true) continue;
        if (device.state && UNUSABLE_STATES.has(device.state.toLowerCase())) continue;
        if (device.class && device.class !== "phone" && device.class !== "tablet") continue;
        if (device.agent && drainedAgents.has(device.agent)) continue;

        // Refresh expiry metadata for leases we own, without listing the device a second time.
        if (device.lease_id && leases.has(device.lease_id)) {
          const held = leases.get(device.lease_id)!;
          held.expiresAt = toIsoExpiry(device.lease_expires_at) ?? held.expiresAt;
          seenPlatformsOnline.add(platform);
          continue;
        }

        if (device.lease_id || device.leased_by) {
          leasedByOthersPlatforms.add(platform);
          continue;
        }

        seenPlatformsOnline.add(platform);
        idlePlatforms.add(platform);
        const caps = device.capabilities ?? undefined;
        const farm: DeviceFarmMetadata = {
          ...(device.driver ? { driver: device.driver } : {}),
          ...(device.agent ? { agentId: device.agent } : {}),
          ...(device.model ? { model: device.model } : {}),
          ...(device.state ? { state: device.state } : {}),
          ...(caps
            ? {
                agentDevice: caps.agent_device,
                stream: caps.stream,
                mjpeg: caps.mjpeg,
                screenshot: caps.screenshot,
              }
            : {}),
        };
        available.push({
          id: device.id,
          platform,
          name: displayNames.get(device.id) ?? baseDeviceName(device),
          version: formatPlatformVersion(platform, device.os_version),
          booted: false,
          physical: device.kind === "real",
          farm,
        });
      }

      // Surface on-demand catalog templates whenever a platform has no idle enrolled device.
      const platformsNeedingCatalog = (["ios", "android"] as const).filter(
        (platform) => !idlePlatforms.has(platform),
      );
      const nextTemplates = new Map<string, FarmCatalogTemplate>();
      if (platformsNeedingCatalog.length > 0) {
        const catalogOpt = yield* executeFarmJson(
          http,
          withOptionalBearer(HttpClientRequest.get(`${hub}/v1/catalog`), token),
          PROBE_TIMEOUT,
        ).pipe(Effect.flatMap(decodeCatalog), Effect.option);
        if (Option.isSome(catalogOpt)) {
          const byModel = new Map<
            string,
            { readonly platform: DevicePlatform; readonly template: FarmCatalogTemplate }
          >();
          for (const tpl of catalogOpt.value.templates ?? []) {
            if (tpl.platform !== "ios" && tpl.platform !== "android") continue;
            if (!platformsNeedingCatalog.includes(tpl.platform)) continue;
            if (tpl.class && tpl.class !== "phone" && tpl.class !== "tablet") continue;
            if (tpl.agents && tpl.agents.length === 0) continue;
            const key = `${tpl.platform}:${tpl.model}`;
            const prev = byModel.get(key);
            if (
              !prev ||
              (tpl.os_version ?? "").localeCompare(prev.template.os_version ?? "", "en", {
                numeric: true,
              }) > 0
            ) {
              byModel.set(key, { platform: tpl.platform, template: tpl });
            }
          }
          for (const { platform, template: tpl } of byModel.values()) {
            const id = `${TEMPLATE_PREFIX}${tpl.id}`;
            nextTemplates.set(id, tpl);
            seenPlatformsOnline.add(platform);
            available.push({
              id,
              platform,
              name: tpl.model,
              version: formatPlatformVersion(platform, tpl.os_version),
              booted: false,
              physical: false,
              farm: {
                ...(tpl.driver ? { driver: tpl.driver } : {}),
                ...(tpl.agents?.[0] ? { agentId: tpl.agents[0] } : {}),
                model: tpl.model,
                state: "template",
                agentDevice: true,
                stream: true,
                mjpeg: true,
                screenshot: true,
              },
            });
          }
        }
      }
      templates.clear();
      for (const [id, tpl] of nextTemplates) {
        templates.set(id, tpl);
      }

      platforms = (["ios", "android"] as const).map((platform) => {
        if (
          seenPlatformsOnline.has(platform) ||
          [...leases.values()].some((lease) => lease.platform === platform)
        ) {
          return { platform, available: true };
        }
        if (leasedByOthersPlatforms.has(platform)) {
          return {
            platform,
            available: false,
            reason: `All ${platform === "ios" ? "iOS" : "Android"} devices on this farm are currently leased.`,
          };
        }
        return {
          platform,
          available: false,
          reason: `This Device Farm hub has no online ${platform === "ios" ? "iOS" : "Android"} devices.`,
        };
      });

      const activeLeases = [...leases.values()].map(leaseToHostDevice);
      return [...activeLeases, ...available];
    },
    Effect.tapError((error) =>
      Effect.sync(() => {
        platforms = (["ios", "android"] as const).map((platform) => ({
          platform,
          available: false,
          reason: error.reason,
        }));
      }),
    ),
  );

  const loadFleet = Effect.fn("FarmDeviceHost.loadFleet")(function* (options?: {
    readonly forceRefresh?: boolean | undefined;
  }): Effect.fn.Return<ReadonlyArray<DeviceHost.HostDevice>, DeviceHostUnavailableError> {
    while (true) {
      if (
        options?.forceRefresh !== true &&
        cachedFleet !== null &&
        cachedFleet.generation === fleetGeneration
      ) {
        const ageMs = (yield* Clock.currentTimeMillis) - cachedFleet.fetchedAtMs;
        if ((sseSynced && ageMs <= FLEET_CACHE_TTL_MS) || ageMs <= SHORT_COALESCE_TTL_MS) {
          return cachedFleet.devices;
        }
      }

      const existing = inFlightFleet;
      if (existing !== null && existing.generation === fleetGeneration) {
        const joined = yield* Deferred.await(existing.deferred).pipe(Effect.result);
        if (joined._tag === "Success") return joined.success;
        if (joined.failure === "peer_interrupted") continue;
        return yield* joined.failure;
      }

      const fetchGeneration = fleetGeneration;
      const deferred = yield* Deferred.make<
        ReadonlyArray<DeviceHost.HostDevice>,
        DeviceHostUnavailableError | "peer_interrupted"
      >();
      const entry = { deferred, generation: fetchGeneration };
      inFlightFleet = entry;

      const result = yield* fetchFleetFromHub().pipe(
        Effect.tap((listed) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              if (fleetGeneration === fetchGeneration) {
                cachedFleet = {
                  devices: listed,
                  fetchedAtMs: now,
                  generation: fetchGeneration,
                };
                if (sseConnected) sseSynced = true;
              }
            }),
          ),
        ),
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            if (inFlightFleet === entry) inFlightFleet = null;
            if (Exit.isSuccess(exit)) {
              yield* Deferred.succeed(deferred, exit.value);
              return;
            }
            const err = Cause.findErrorOption(exit.cause);
            if (Option.isSome(err)) {
              yield* Deferred.fail(deferred, err.value);
            } else {
              yield* Deferred.fail(deferred, "peer_interrupted" as const);
            }
          }),
        ),
      );
      return result;
    }
  });

  const reserveSlot = slotLock.withPermit(
    Effect.suspend(() => {
      if (leases.size + starting >= config.maxLeases) {
        return FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
          action: "acquire",
          outcome: "limit_reached",
        }).pipe(
          Effect.andThen(
            Effect.fail(
              unavailable(
                `${config.label} is limited to ${config.maxLeases} ${config.maxLeases === 1 ? "device" : "devices"} at once. Return a leased device in the Device panel first.`,
              ),
            ),
          ),
        );
      }
      starting++;
      return Effect.void;
    }),
  );

  const openLease = Effect.fn("FarmDeviceHost.openLease")(function* (
    device: DeviceHost.HostDevice,
    context: DeviceHost.DeviceOpenContext | undefined,
  ) {
    const startedMs = yield* Clock.currentTimeMillis;
    const token = yield* currentToken;
    const stopsAtOpen = stops;
    const idempotencyKey = `oni-${(yield* Random.nextIntBetween(0, 0xffffffff)).toString(16).padStart(8, "0")}${(yield* Random.nextIntBetween(0, 0xffffffff)).toString(16).padStart(8, "0")}`;
    const purpose = context?.threadId ? `onicode:${context.threadId}` : "onicode";
    const farm = context?.farm;

    const isTemplate = device.id.startsWith(TEMPLATE_PREFIX);
    const isSelector = device.id.startsWith(FARM_SELECTOR_PREFIX);
    const template = isTemplate ? templates.get(device.id) : undefined;
    if (isTemplate && !template) {
      const reason =
        "This Device Farm template is no longer listed. Refresh the device list and try again.";
      return yield* new DeviceBootError({
        hostId,
        deviceId: device.id,
        reason: "launch_failed",
        diagnostics: reason,
        cause: new Error(reason),
      });
    }
    const requestAgentDevice = template || isSelector ? true : device.farm?.agentDevice === true;
    const requestedMinutes =
      farm?.minutes !== undefined && Number.isFinite(farm.minutes)
        ? Math.min(config.maxLeaseMinutes, Math.max(1, Math.trunc(farm.minutes)))
        : config.maxLeaseMinutes;
    const waitSeconds = farm?.wait !== undefined ? Math.max(0, Math.trunc(farm.wait)) : 0;
    const minOs = parseMinOs(farm?.minOs);
    const requires = farm?.driver?.trim() ? [farm.driver.trim()] : undefined;
    const sharedOverrides: FarmClient.LeaseRequestInput = {
      minutes: requestedMinutes,
      ephemeral: farm?.ephemeral ?? false,
      wait: waitSeconds,
      purpose,
      ...(minOs !== undefined ? { min_os: minOs } : {}),
      ...(requires !== undefined ? { requires } : {}),
      ...(farm?.baseline ? { baseline: farm.baseline } : {}),
      ...(farm?.excludeDevices && farm.excludeDevices.length > 0
        ? { exclude_devices: farm.excludeDevices }
        : {}),
      ...(farm?.runId ? { run_id: farm.runId } : {}),
      ...(farm?.label ? { label: farm.label } : {}),
    };

    // Default ephemeral to false so release shuts down safely unless the caller opts in.
    const payload = FarmClient.makeLeaseRequest(
      template
        ? {
            ...sharedOverrides,
            platform: template.platform,
            kind: farm?.kind ?? "virtual",
            model: farm?.model ?? template.model,
            ...(farm?.os || template.os_version ? { os: farm?.os ?? template.os_version } : {}),
            ...(template.image_tag ? { image_tag: template.image_tag } : {}),
            sticky: farm?.sticky ?? false,
            agent_device: true,
            ...(template.platform === "ios" ? { mode: config.iosMode } : {}),
          }
        : isSelector
          ? {
              ...sharedOverrides,
              platform: device.platform,
              ...(farm?.kind ? { kind: farm.kind } : {}),
              ...(farm?.model ? { model: farm.model } : {}),
              ...(farm?.os ? { os: farm.os } : {}),
              sticky: farm?.sticky ?? false,
              agent_device: true,
              ...(device.platform === "ios" && farm?.kind !== "real"
                ? { mode: config.iosMode }
                : {}),
            }
          : {
              ...sharedOverrides,
              device: device.id,
              ...(farm?.kind ? { kind: farm.kind } : {}),
              ...(farm?.model ? { model: farm.model } : {}),
              ...(farm?.os ? { os: farm.os } : {}),
              sticky: farm?.sticky ?? config.sticky,
              agent_device: requestAgentDevice,
              ...(device.platform === "ios" && !device.physical ? { mode: config.iosMode } : {}),
            },
    );
    const requestTimeout = Duration.millis(
      Math.max(Duration.toMillis(OPEN_TIMEOUT), (waitSeconds + 120) * 1_000),
    );

    // Keep POST /v1/leases interruptible while waiting on the hub, then register (or release if
    // stopped) uninterruptibly so an interrupt right after the response never orphans a hub lease.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const leaseView = yield* restore(
          executeFarmJson(
            http,
            withOptionalBearer(
              HttpClientRequest.post(`${hub}/v1/leases`).pipe(
                HttpClientRequest.setHeader(IDEMPOTENCY_KEY_HEADER, idempotencyKey),
                HttpClientRequest.bodyJsonUnsafe(payload),
              ),
              token,
            ),
            requestTimeout,
          ),
        ).pipe(
          Effect.flatMap(decodeLease),
          Effect.tapError(() =>
            Effect.gen(function* () {
              const duration = (yield* Clock.currentTimeMillis) - startedMs;
              yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
                action: "acquire",
                outcome: "failed",
                platform: device.platform,
                physical: device.physical,
              });
              yield* FeatureMetrics.sample(FeatureMetrics.deviceFarmLeaseAcquireMs, duration, {
                platform: device.platform,
                physical: device.physical,
                outcome: "failed",
              });
            }),
          ),
          Effect.mapError((cause) => {
            const formatted = formatLeaseFailureDiagnostics(
              cause,
              hub,
              config.label,
              token !== null,
            );
            return new DeviceBootError({
              hostId,
              deviceId: device.id,
              reason: formatted.reason,
              diagnostics: formatted.diagnostics,
              cause,
            });
          }),
        );

        const encodedId = encodeURIComponent(leaseView.id);
        const access = leaseView.access ?? undefined;
        const defaultStreamUrl = `${hub}/v1/leases/${encodedId}/stream`;
        const defaultMjpegUrl = `${hub}/v1/leases/${encodedId}/stream.mjpeg`;
        const defaultInputUrl = `${hub.replace(/^http/, "ws")}/v1/leases/${encodedId}/input`;
        const defaultScreenshotUrl = `${hub}/v1/leases/${encodedId}/screenshot`;
        const streamUrl =
          (access?.stream_url ? normalizeProxyUrl(hub, access.stream_url) : null) ??
          defaultStreamUrl;
        const mjpegUrl =
          (access?.mjpeg_url ? normalizeProxyUrl(hub, access.mjpeg_url) : null) ?? defaultMjpegUrl;
        const inputWsUrl = (
          (access?.input_ws_url ? normalizeProxyUrl(hub, access.input_ws_url) : null) ??
          defaultInputUrl
        ).replace(/^http/, "ws");
        const screenshotUrl =
          (access?.screenshot_url ? normalizeProxyUrl(hub, access.screenshot_url) : null) ??
          defaultScreenshotUrl;
        const agentDeviceUrl = access?.agent_device_url
          ? (normalizeProxyUrl(hub, access.agent_device_url) ?? undefined)
          : undefined;
        const agentDeviceToken = access?.agent_device_token ?? undefined;
        const nowMs = yield* Clock.currentTimeMillis;

        const opened: Lease = {
          leaseId: leaseView.id,
          farmDeviceId: leaseView.device_id,
          platform:
            leaseView.platform === "ios" || leaseView.platform === "android"
              ? leaseView.platform
              : device.platform,
          physical: farm?.kind ? farm.kind === "real" : device.physical,
          name: isSelector
            ? leaseView.device_name || device.name || leaseView.device_id
            : device.name || leaseView.device_name || leaseView.device_id,
          version: device.version,
          driver: farm?.driver ?? device.farm?.driver,
          agentId: device.farm?.agentId,
          model: farm?.model ?? device.farm?.model,
          stream: access ? Boolean(access.stream_url) : (device.farm?.stream ?? true),
          mjpeg: access ? Boolean(access.mjpeg_url) : (device.farm?.mjpeg ?? true),
          screenshot: access ? Boolean(access.screenshot_url) : (device.farm?.screenshot ?? true),
          agentDevice: Boolean(agentDeviceUrl && agentDeviceToken),
          stopOnRelease:
            template || farm?.ephemeral ? true : !device.physical && config.stopOnRelease,
          requestedMinutes,
          streamUrl,
          mjpegUrl,
          inputWsUrl,
          screenshotUrl,
          agentDeviceUrl,
          agentDeviceToken,
          authToken: token,
          expiresAt: toIsoExpiry(leaseView.expires_at),
          lastActivityMs: nowMs,
          appliedSettings: {},
        };

        if (stops !== stopsAtOpen) {
          yield* release(opened);
          yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
            action: "acquire",
            outcome: "cancelled",
            platform: opened.platform,
            physical: opened.physical,
          });
          return yield* unavailable("Device support stopped while the device was opening.");
        }

        leases.set(opened.leaseId, opened);
        if (cachedFleet !== null) {
          const leaseDevice = leaseToHostDevice(opened);
          cachedFleet = {
            devices: [
              leaseDevice,
              ...cachedFleet.devices.filter(
                (entry) => entry.id !== opened.farmDeviceId && entry.id !== opened.leaseId,
              ),
            ],
            fetchedAtMs: nowMs,
            generation: fleetGeneration,
          };
        }
        yield* FiberMap.run(keepAlive, opened.leaseId, renewLoop(opened));
        const duration = nowMs - startedMs;
        yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
          action: "acquire",
          outcome: "ok",
          platform: opened.platform,
          physical: opened.physical,
        });
        yield* FeatureMetrics.sample(FeatureMetrics.deviceFarmLeaseAcquireMs, duration, {
          platform: opened.platform,
          physical: opened.physical,
          outcome: "ok",
        });
        return opened.leaseId;
      }),
    );
  });

  const leaseFor = (deviceId: string) => Option.fromNullishOr(leases.get(deviceId));
  const operationError = (operation: string) => (cause: unknown) =>
    new DeviceOperationError({ operation, reason: "request_failed", cause });

  const leaseAccess = (lease: Lease): Access => ({
    adb: null,
    agent_device_url: lease.agentDeviceUrl ?? null,
    agent_device_token: lease.agentDeviceToken ?? null,
    device_selector: null,
    stream_url: lease.streamUrl,
    mjpeg_url: lease.mjpegUrl,
    input_ws_url: lease.inputWsUrl,
    screenshot_url: lease.screenshotUrl,
  });

  const runLeaseAgentCommand = Effect.fn("FarmDeviceHost.agentCommand")(function* (
    lease: Lease,
    params: {
      readonly command: string;
      readonly positionals: ReadonlyArray<string>;
      readonly flags?: Readonly<Record<string, unknown>> | undefined;
      readonly input?: Readonly<Record<string, unknown>> | undefined;
      readonly meta?: Readonly<Record<string, unknown>> | undefined;
    },
    timeout: Duration.Input = REQUEST_TIMEOUT,
  ) {
    yield* touchLeaseRecord(lease);
    const result = yield* clientFor(lease.authToken).pipe(
      Effect.flatMap((client) =>
        client.agentDeviceRpc(
          leaseAccess(lease),
          "agent_device.command",
          {
            session: `farm-${lease.leaseId}`,
            command: params.command,
            positionals: [...params.positionals],
            flags: params.flags ?? {},
            ...(params.input !== undefined ? { input: params.input } : {}),
            ...(params.meta !== undefined ? { meta: params.meta } : {}),
          },
          { timeout },
        ),
      ),
      Effect.mapError(operationError(params.command)),
    );
    if (isRecord(result) && result.ok === false) {
      const errObj = isRecord(result.error) ? result.error : undefined;
      const errCode = typeof errObj?.code === "string" ? errObj.code : "";
      if (errCode === "UNSUPPORTED_OPERATION" || errCode === "UNSUPPORTED_PLATFORM") {
        return yield* new DeviceActionUnavailableError({
          operation: params.command,
          platform: lease.platform,
          reason: "unsupported",
        });
      }
      return yield* new DeviceOperationError({
        operation: params.command,
        reason: "command_failed",
        cause: errObj ?? result,
      });
    }
    return result;
  });

  const screenshotLease = Effect.fn("FarmDeviceHost.screenshot")(function* (lease: Lease) {
    yield* touchLeaseRecord(lease);
    const { format, queryToken } = parseScreenshotParams(lease.screenshotUrl);
    const bearer = leaseBearerForUrl(lease, lease.screenshotUrl);
    const shot = yield* clientFor(lease.authToken).pipe(
      Effect.flatMap((client) =>
        client.leaseScreenshot(lease.leaseId, {
          format,
          ...(queryToken !== undefined ? { token: queryToken } : {}),
          ...(bearer !== null ? { bearerToken: bearer } : {}),
        }),
      ),
      Effect.timeout(SCREENSHOT_TIMEOUT),
      Effect.tapError(() =>
        FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
          action: "screenshot",
          outcome: "failed",
          platform: lease.platform,
          physical: lease.physical,
        }),
      ),
      Effect.mapError(operationError("screenshot")),
    );
    yield* FeatureMetrics.count(FeatureMetrics.deviceFarmLeases, {
      action: "screenshot",
      outcome: "ok",
      platform: lease.platform,
      physical: lease.physical,
    });
    return shot.bytes;
  });

  const logsLease = Effect.fn("FarmDeviceHost.logs")(function* (
    lease: Lease,
    options?: DeviceHost.DeviceLogsOptions,
  ) {
    yield* touchLeaseRecord(lease);
    const lines = Math.min(10_000, Math.max(1, Math.trunc(options?.lines ?? 200)));
    const logsUrl = `${hub}/v1/leases/${encodeURIComponent(lease.leaseId)}/logs`;
    const bearer = leaseBearerForUrl(lease, logsUrl);
    return yield* clientFor(lease.authToken).pipe(
      Effect.flatMap((client) =>
        client.leaseLogs(lease.leaseId, {
          lines,
          ...(options?.filter?.trim() ? { filter: options.filter.trim() } : {}),
          ...(bearer !== null ? { bearerToken: bearer } : {}),
        }),
      ),
      Effect.timeout(LOGS_TIMEOUT),
      Effect.mapError(operationError("logs")),
    );
  });

  const iosDiagLease = Effect.fn("FarmDeviceHost.iosDiag")(function* (lease: Lease, op: IosDiagOp) {
    if (lease.platform !== "ios" || lease.driver === "ios-simulator") {
      return yield* new DeviceActionUnavailableError({
        operation: `iosDiag:${op.op}`,
        platform: lease.platform,
        reason: "unsupported",
      });
    }
    yield* touchLeaseRecord(lease);
    const diagUrl = `${hub}/v1/leases/${encodeURIComponent(lease.leaseId)}/ios/diag`;
    const bearer = leaseBearerForUrl(lease, diagUrl);
    return yield* clientFor(lease.authToken).pipe(
      Effect.flatMap((client) =>
        client.leaseIosDiag(
          lease.leaseId,
          op,
          bearer !== null ? { bearerToken: bearer } : undefined,
        ),
      ),
      Effect.timeout(IOS_DIAG_TIMEOUT),
      Effect.mapError(operationError(`iosDiag:${op.op}`)),
    );
  });

  const uploadArtifactForLease = Effect.fn("FarmDeviceHost.uploadArtifact")(function* (
    lease: Lease,
    artifactPath: string,
  ) {
    const adBase = lease.agentDeviceUrl?.replace(/\/+$/, "");
    if (!adBase || !lease.agentDeviceToken) {
      return yield* unavailable(
        "App install on Device Farm requires agent-device to be enabled on this device's farm agent.",
      );
    }
    const authToken = lease.agentDeviceToken;
    const authHeaders: Record<string, string> = {
      authorization: `Bearer ${authToken}`,
      [AgentDeviceHeader.token]: authToken,
    };

    const prepared = yield* Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const info = yield* fs
          .stat(artifactPath)
          .pipe(Effect.mapError(operationError("install app")));
        const fileName = path.basename(artifactPath);
        if (info.type === "Directory") {
          const tmpDir = yield* fs
            .makeTempDirectoryScoped({ prefix: "oni-farm-app-" })
            .pipe(Effect.mapError(operationError("install app")));
          const archivePath = path.join(tmpDir, `${fileName}.tar.gz`);
          yield* packTarGz(path.dirname(artifactPath), fileName, archivePath);
          const bytes = yield* fs
            .readFile(archivePath)
            .pipe(Effect.mapError(operationError("install app")));
          return {
            fileName,
            bytes,
            artifactType: "app-bundle" as const,
            contentType: "application/gzip",
          };
        }
        const bytes = yield* fs
          .readFile(artifactPath)
          .pipe(Effect.mapError(operationError("install app")));
        return {
          fileName,
          bytes,
          artifactType: "file" as const,
          contentType: "application/octet-stream",
        };
      }).pipe(Effect.provide(fsServices)),
    );

    const sha256 = yield* sha256Hex(prepared.bytes);
    const attemptId = `oni-${(yield* Random.nextIntBetween(0, 0xffffffff)).toString(16).padStart(8, "0")}`;

    const preflightOpt = yield* executeFarmJson(
      http,
      HttpClientRequest.post(`${adBase}/upload/preflight`).pipe(
        HttpClientRequest.setHeaders(authHeaders),
        HttpClientRequest.bodyJsonUnsafe({
          uploadAttemptId: attemptId,
          sha256,
          fileName: prepared.fileName,
          sizeBytes: prepared.bytes.byteLength,
          artifactType: prepared.artifactType,
          platform: lease.platform,
          contentType: prepared.contentType,
        }),
      ),
      REQUEST_TIMEOUT,
    ).pipe(Effect.option);

    if (Option.isSome(preflightOpt) && isRecord(preflightOpt.value)) {
      const body = preflightOpt.value;
      const uploadId = typeof body.uploadId === "string" ? body.uploadId : undefined;
      if (body.ok === true && body.cacheHit === true && uploadId) {
        return { uploadId, fileName: prepared.fileName };
      }
      const uploadObj = isRecord(body.upload) ? body.upload : undefined;
      const rawUploadUrl = typeof uploadObj?.url === "string" ? uploadObj.url : undefined;
      if (body.ok === true && uploadId && rawUploadUrl) {
        const directUrl = normalizeProxyUrl(hub, rawUploadUrl);
        if (!directUrl) {
          return yield* new DeviceOperationError({
            operation: "install app",
            reason: "request_failed",
            cause: new Error("Refused cross-origin artifact upload URL from Device Farm hub."),
          });
        }
        const extraHeaders: Record<string, string> = {};
        if (isRecord(uploadObj?.headers)) {
          for (const [key, value] of Object.entries(uploadObj.headers)) {
            if (typeof value === "string") extraHeaders[key] = value;
          }
        }
        const putStatus = yield* Effect.scoped(
          http
            .execute(
              HttpClientRequest.put(directUrl).pipe(
                HttpClientRequest.setHeaders({ ...extraHeaders, ...authHeaders }),
                HttpClientRequest.bodyUint8Array(prepared.bytes, prepared.contentType),
              ),
            )
            .pipe(
              Effect.map((res) => res.status),
              Effect.timeout(INSTALL_TIMEOUT),
              Effect.mapError(operationError("install app")),
            ),
        );
        if (putStatus < 200 || putStatus >= 300) {
          return yield* new DeviceOperationError({
            operation: "install app",
            reason: "request_failed",
            cause: new Error(`Direct artifact upload failed with HTTP ${putStatus}.`),
          });
        }
        const finalized = yield* executeFarmJson(
          http,
          HttpClientRequest.post(`${adBase}/upload/finalize`).pipe(
            HttpClientRequest.setHeaders(authHeaders),
            HttpClientRequest.bodyJsonUnsafe({ uploadId }),
          ),
          REQUEST_TIMEOUT,
        ).pipe(Effect.mapError(operationError("install app")));
        const finalId =
          isRecord(finalized) && finalized.ok === true && typeof finalized.uploadId === "string"
            ? finalized.uploadId
            : uploadId;
        return { uploadId: finalId, fileName: prepared.fileName };
      }
    }

    // Fall back to legacy single-POST upload for older agent-device proxies without preflight.
    const legacy = yield* executeFarmJson(
      http,
      HttpClientRequest.post(`${adBase}/upload`).pipe(
        HttpClientRequest.setHeaders({
          ...authHeaders,
          "x-artifact-type": prepared.artifactType,
          "x-artifact-filename": prepared.fileName,
          "x-artifact-hash": sha256,
          "x-artifact-hash-algorithm": "sha256",
        }),
        HttpClientRequest.bodyUint8Array(prepared.bytes, prepared.contentType),
      ),
      INSTALL_TIMEOUT,
    ).pipe(Effect.mapError(operationError("install app")));
    const legacyId =
      isRecord(legacy) && legacy.ok === true && typeof legacy.uploadId === "string"
        ? legacy.uploadId
        : undefined;
    if (!legacyId) {
      return yield* new DeviceOperationError({
        operation: "install app",
        reason: "request_failed",
        cause: new Error("Device Farm upload response did not return an uploadId."),
      });
    }
    return { uploadId: legacyId, fileName: prepared.fileName };
  });

  const installAppLease = Effect.fn("FarmDeviceHost.installApp")(function* (
    lease: Lease,
    options: DeviceHost.DeviceInstallAppOptions,
  ) {
    yield* touchLeaseRecord(lease);
    const { uploadId, fileName } = yield* uploadArtifactForLease(lease, options.path);
    const result = yield* runLeaseAgentCommand(
      lease,
      {
        command: "install",
        positionals: options.appId ? [options.appId, fileName] : [fileName],
        meta: { uploadedArtifactId: uploadId },
      },
      INSTALL_TIMEOUT,
    );
    const data =
      isRecord(result) && isRecord(result.data)
        ? result.data
        : isRecord(result)
          ? result
          : undefined;
    const resolvedAppId =
      (typeof data?.bundleId === "string" && data.bundleId) ||
      (typeof data?.packageName === "string" && data.packageName) ||
      (typeof data?.app === "string" && data.app) ||
      options.appId;
    return resolvedAppId ? { appId: resolvedAppId } : {};
  });

  const actionLease = Effect.fn("FarmDeviceHost.action")(function* (
    lease: Lease,
    input: Parameters<NonNullable<DeviceHost.DeviceOperations["action"]>>[1],
  ) {
    yield* touchLeaseRecord(lease);
    if (!lease.agentDeviceUrl || !lease.agentDeviceToken) {
      return yield* new DeviceActionUnavailableError({
        operation: `${input.type} (agent-device is disabled on this Device Farm agent)`,
        platform: lease.platform,
        reason: "unsupported",
      });
    }
    const plan = planFarmDeviceAction(lease.platform, lease.physical, input);
    if (!plan.supported) {
      return yield* new DeviceActionUnavailableError({
        operation: plan.operation,
        platform: lease.platform,
        reason: "unsupported",
      });
    }
    for (const cmd of plan.commands) {
      yield* runLeaseAgentCommand(lease, cmd);
    }
    if (plan.settingsPatch) {
      lease.appliedSettings = { ...lease.appliedSettings, ...plan.settingsPatch };
    }
  });

  const detailLease = Effect.fn("FarmDeviceHost.detail")(function* (lease: Lease) {
    yield* touchLeaseRecord(lease);
    if (!lease.agentDeviceUrl || !lease.agentDeviceToken) {
      return { settings: { ...lease.appliedSettings }, foregroundApp: null };
    }
    const [appStateOpt, textSizeOpt] = yield* Effect.all(
      [
        runLeaseAgentCommand(lease, { command: "appstate", positionals: [] }).pipe(
          Effect.map(parseFarmAppState),
          Effect.option,
        ),
        runLeaseAgentCommand(lease, { command: "settings", positionals: ["text-size"] }).pipe(
          Effect.map(parseFarmTextSize),
          Effect.option,
        ),
      ],
      { concurrency: 2 },
    );
    const textSize = Option.getOrUndefined(textSizeOpt);
    return {
      settings: {
        ...lease.appliedSettings,
        ...(textSize !== undefined ? { textSize } : {}),
      },
      foregroundApp: Option.getOrElse(appStateOpt, () => null),
    };
  });

  const listDevices: NonNullable<DeviceHost.DeviceOperations["listDevices"]> = (options) =>
    loadFleet({ forceRefresh: options?.forceRefresh ?? false }).pipe(
      Effect.mapError((error) => operationError("list")(error)),
      Effect.map((listed) => ({
        devices: listed,
        detail: undefined,
      })),
    );

  const devices: DeviceHost.DeviceOperations = {
    list: listDevices({ forceRefresh: true }),
    listDevices,
    boot: (device, context) => {
      if (leases.has(device.id)) return Effect.succeed(device.id);
      if (!device.id.startsWith(FARM_SELECTOR_PREFIX)) {
        for (const existing of leases.values()) {
          if (existing.farmDeviceId === device.id) return Effect.succeed(existing.leaseId);
        }
      }
      return Effect.acquireUseRelease(
        reserveSlot,
        () => openLease(device, context),
        () => Effect.sync(() => void starting--),
      );
    },
    attach: () => Effect.void,
    shutdown: (device) =>
      Option.match(leaseFor(device.id), {
        onNone: () => Effect.void,
        onSome: (lease) =>
          FiberMap.remove(keepAlive, lease.leaseId).pipe(Effect.andThen(release(lease))),
      }),
    screenshot: (device) =>
      Option.match(leaseFor(device.id), {
        onNone: () =>
          Effect.fail(operationError("screenshot")(new Error("This Device Farm lease has ended."))),
        onSome: screenshotLease,
      }),
    action: (device, input) =>
      Option.match(leaseFor(device.id), {
        onNone: () => Effect.fail(unavailable("This Device Farm lease has ended.")),
        onSome: (lease) => actionLease(lease, input),
      }),
    detail: (device) =>
      Option.match(leaseFor(device.id), {
        onNone: () => Effect.succeed({ settings: {}, foregroundApp: null }),
        onSome: detailLease,
      }),
    logs: (device, options) =>
      Option.match(leaseFor(device.id), {
        onNone: () => Effect.fail(unavailable("This Device Farm lease has ended.")),
        onSome: (lease) => logsLease(lease, options),
      }),
    installApp: (device, options) =>
      Option.match(leaseFor(device.id), {
        onNone: () => Effect.fail(unavailable("This Device Farm lease has ended.")),
        onSome: (lease) => installAppLease(lease, options),
      }),
    iosDiag: (device, op) =>
      Option.match(leaseFor(device.id), {
        onNone: () => Effect.fail(unavailable("This Device Farm lease has ended.")),
        onSome: (lease) => iosDiagLease(lease, op),
      }),
    touchLease: (deviceId) =>
      Effect.suspend(() => {
        const lease = findLeaseByAnyId(deviceId);
        return lease ? touchLeaseRecord(lease) : Effect.void;
      }),
    agentEndpoint: (deviceId) =>
      Option.match(leaseFor(deviceId), {
        onNone: () => Effect.fail(unavailable("This Device Farm lease has ended.")),
        onSome: (lease) =>
          lease.agentDeviceUrl && lease.agentDeviceToken
            ? Effect.succeed({
                baseUrl: lease.agentDeviceUrl,
                token: lease.agentDeviceToken,
                agentDeviceId: null,
                session: `farm-${lease.leaseId}`,
              })
            : Effect.fail(
                unavailable(
                  "Agent automation (agent-device) is not enabled on this device's farm agent. You can still view and interact with it in the Device panel.",
                ),
              ),
      }),
    endsDevices: true,
  };

  /**
   * Routes AVCC stream, MJPEG stream, and interactive input WebSocket directly to the
   * lease's Device Farm endpoints, authenticating with the lease token or hub credential.
   */
  const upstream: NonNullable<DeviceHost.DeviceHostReady["upstream"]> = (hubPath, search) =>
    Effect.sync(() => {
      const avcc = AVCC_STREAM_PATH.exec(hubPath);
      const mjpeg = avcc ? null : MJPEG_STREAM_PATH.exec(hubPath);
      let deviceId: string | null;
      try {
        deviceId = avcc
          ? decodeURIComponent(avcc[1]!)
          : mjpeg
            ? decodeURIComponent(mjpeg[1]!)
            : hubPath === INPUT_PATH
              ? search.get("device")
              : null;
      } catch {
        return null;
      }
      const lease = deviceId === null ? undefined : leases.get(deviceId);
      if (!lease) return null;
      const targetUrl = avcc ? lease.streamUrl : mjpeg ? lease.mjpegUrl : lease.inputWsUrl;
      return {
        url: targetUrl,
        headers: leaseHeaders(lease, targetUrl),
        protocols: [],
      };
    });

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = Effect.fn(
    "FarmDeviceHost.ensureReady",
  )(function* () {
    if (!ready) {
      ready = {
        nodePath: process.execPath,
        hub: { origin: hub },
        devices,
        upstream,
        run: () =>
          Effect.succeed({
            stdout: "",
            stderr: "Device Farm devices cannot run host commands.",
            code: 127,
          }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
      };
    }
    if (onChange) {
      const hasWatcher = yield* FiberMap.has(watchers, "sse");
      if (!hasWatcher) {
        yield* FiberMap.run(watchers, "sse", watchEvents());
      }
    }
    return ready;
  });

  const stopAll = Effect.gen(function* () {
    stops++;
    sseConnected = false;
    sseSynced = false;
    cachedFleet = null;
    invalidateFleetCache();
    yield* FiberMap.clear(watchers);
    yield* FiberMap.clear(keepAlive);
    yield* Effect.forEach([...leases.values()], release, { discard: true, concurrency: 4 });
    ready = null;
  }).pipe(Effect.ignore);
  yield* Effect.addFinalizer(() => stopAll);

  const platformAvailability = (platform: DevicePlatform) =>
    loadFleet({ forceRefresh: false }).pipe(
      Effect.ignore,
      Effect.map(
        (): DevicePlatformAvailability =>
          platforms.find((candidate) => candidate.platform === platform) ?? {
            platform,
            available: false,
          },
      ),
    );

  const summary: Effect.Effect<DeviceHostSummary> = Effect.sync(() => ({
    id: hostId,
    label: config.label,
    kind: "farm" as const,
    platforms,
    hubInstalled: true,
    agentDeviceInstalled: true,
    hubUrl: hub,
    ...(hubVersion !== undefined ? { hubVersion } : {}),
    ...(queueWaiting !== undefined ? { queueWaiting } : {}),
    ...(agents !== undefined ? { agents } : {}),
  }));

  return DeviceHost.DeviceHost.of({
    id: hostId,
    label: config.label,
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady: Effect.fn("FarmDeviceHost.ensureAgentReady")(function* (onPhase) {
      return { ...(yield* ensureReady(onPhase)), agentDevice: null };
    }),
    current: Effect.sync(() => ready),
    stopAgent: Effect.void,
    stop: stopAll,
  });
});
