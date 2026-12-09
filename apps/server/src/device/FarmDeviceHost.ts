/**
 * Devices leased from an aislopware Device Farm hub (https://github.com/aislopware/devicefarm).
 * Talks directly to the hub's HTTP, SSE, and WebSocket APIs without spawning local CLI helpers.
 */
import {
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
  type FarmDeviceHostConfig,
  type ServerSettingsError,
  type SettingsSecretValue,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import * as HostProcess from "@onicode/shared/HostProcess";
import { truncate } from "@onicode/shared/String";

import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as DeviceHost from "./DeviceHost.ts";

const REQUEST_TIMEOUT = Duration.seconds(15);
const PROBE_TIMEOUT = Duration.seconds(3);
const SSE_CONNECT_TIMEOUT = Duration.seconds(20);
// vphone cold boots and fresh simulator images can take several minutes to prepare.
const OPEN_TIMEOUT = Duration.minutes(8);
const SCREENSHOT_TIMEOUT = Duration.seconds(50);
const RENEW_INTERVAL = Duration.minutes(2);
const RENEW_EXTENSION_MINUTES = 15;
const UNLIMITED_LEASE_THRESHOLD = 1_000_000;

const AVCC_STREAM_PATH = /^\/vendor\/serve-sim\/helper\/([^/]+)\/stream\.avcc$/;
const MJPEG_STREAM_PATH = /^\/vendor\/serve-sim\/helper\/([^/]+)\/stream\.mjpeg$/;
const INPUT_PATH = "/vendor/serve-sim/helper/ws";
const TEMPLATE_PREFIX = "farm-tpl:";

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

class FarmHttpError extends Schema.TaggedError<FarmHttpError>()("FarmHttpError", {
  status: Schema.Int,
  code: Schema.optional(Schema.String),
  reason: Schema.String,
  hint: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.hint ? `${this.reason} ${this.hint}` : this.reason;
  }
}

const FarmApiErrorBody = Schema.Struct({
  error: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  hint: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeApiErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(FarmApiErrorBody));

const FarmLeaseLimitsWire = Schema.Struct({
  max_leases: Schema.optional(Schema.NullOr(Schema.Number)),
  default_minutes: Schema.optional(Schema.NullOr(Schema.Number)),
  max_minutes: Schema.optional(Schema.NullOr(Schema.Number)),
  max_concurrent_leases: Schema.optional(Schema.NullOr(Schema.Number)),
  default_lease_minutes: Schema.optional(Schema.NullOr(Schema.Number)),
  max_lease_minutes: Schema.optional(Schema.NullOr(Schema.Number)),
});

const FarmWhoAmI = Schema.Struct({
  principal: Schema.String,
  kind: Schema.optional(Schema.NullOr(Schema.String)),
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
  admin: Schema.optional(Schema.Boolean),
  role: Schema.optional(Schema.NullOr(Schema.String)),
  auth: Schema.optional(Schema.NullOr(Schema.String)),
  version: Schema.optional(Schema.NullOr(Schema.String)),
  limits: Schema.optional(Schema.NullOr(FarmLeaseLimitsWire)),
});
const decodeWhoAmI = Schema.decodeUnknownEffect(FarmWhoAmI);

const FarmIdentityFallback = Schema.Struct({
  name: Schema.String,
  role: Schema.optional(Schema.NullOr(Schema.String)),
  principal: Schema.optional(Schema.NullOr(Schema.String)),
  admin: Schema.optional(Schema.Boolean),
  limits: Schema.optional(Schema.NullOr(FarmLeaseLimitsWire)),
});
const decodeIdentityFallback = Schema.decodeUnknownEffect(FarmIdentityFallback);

const FarmHealth = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  version: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeHealth = Schema.decodeUnknownEffect(FarmHealth);

const FarmCapabilitiesWire = Schema.Struct({
  adb: Schema.optional(Schema.Boolean),
  agent_device: Schema.optional(Schema.Boolean),
  stream: Schema.optional(Schema.Boolean),
  mjpeg: Schema.optional(Schema.Boolean),
  screenshot: Schema.optional(Schema.Boolean),
});

const FarmDeviceWire = Schema.Struct({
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
  capabilities: Schema.optional(Schema.NullOr(FarmCapabilitiesWire)),
  agent: Schema.optional(Schema.NullOr(Schema.String)),
  online: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  leased_by: Schema.optional(Schema.NullOr(Schema.String)),
  lease_id: Schema.optional(Schema.NullOr(Schema.String)),
  lease_expires_at: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
});
type FarmDeviceWire = typeof FarmDeviceWire.Type;
const decodeDeviceList = Schema.decodeUnknownEffect(Schema.Array(FarmDeviceWire));

const FarmStatusWire = Schema.Struct({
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
const decodeStatus = Schema.decodeUnknownEffect(FarmStatusWire);

const FarmTemplateWire = Schema.Struct({
  id: Schema.String,
  platform: Schema.String,
  driver: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.String,
  class: Schema.optional(Schema.NullOr(Schema.String)),
  os_version: Schema.optional(Schema.NullOr(Schema.String)),
  image_tag: Schema.optional(Schema.NullOr(Schema.String)),
  agents: Schema.optional(Schema.Array(Schema.String)),
});
type FarmTemplateWire = typeof FarmTemplateWire.Type;

const FarmCatalogWire = Schema.Struct({
  templates: Schema.optional(Schema.Array(FarmTemplateWire)),
});
const decodeCatalog = Schema.decodeUnknownEffect(FarmCatalogWire);

const FarmAccessWire = Schema.Struct({
  adb: Schema.optional(Schema.NullOr(Schema.String)),
  agent_device_url: Schema.optional(Schema.NullOr(Schema.String)),
  agent_device_token: Schema.optional(Schema.NullOr(Schema.String)),
  device_selector: Schema.optional(Schema.NullOr(Schema.String)),
  stream_url: Schema.optional(Schema.NullOr(Schema.String)),
  mjpeg_url: Schema.optional(Schema.NullOr(Schema.String)),
  input_ws_url: Schema.optional(Schema.NullOr(Schema.String)),
  screenshot_url: Schema.optional(Schema.NullOr(Schema.String)),
});

const FarmLeaseWire = Schema.Struct({
  id: Schema.String,
  device_id: Schema.String,
  platform: Schema.String,
  device_name: Schema.optional(Schema.NullOr(Schema.String)),
  expires_at: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  access: Schema.optional(Schema.NullOr(FarmAccessWire)),
});
const decodeLease = Schema.decodeUnknownEffect(FarmLeaseWire);
const decodeLeaseOption = Schema.decodeUnknownOption(FarmLeaseWire);

const FarmLeaseChangedEvent = Schema.Struct({
  lease_id: Schema.optional(Schema.String),
  device_id: Schema.optional(Schema.String),
  action: Schema.optional(Schema.String),
});
const decodeLeaseChangedEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(FarmLeaseChangedEvent),
);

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
  readonly streamUrl: string;
  readonly mjpegUrl: string;
  readonly inputWsUrl: string;
  readonly screenshotUrl: string;
  readonly agentDeviceUrl?: string | undefined;
  readonly agentDeviceToken?: string | undefined;
  /** Token used when acquiring the lease; release and renew never depend on re-reading settings. */
  readonly authToken: string | null;
  expiresAt?: string | undefined;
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
  const trimmed = raw?.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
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

const isLoopbackOrigin = (raw: string): boolean => {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
};

/**
 * Resolves a hub-provided lease access URL, restores https/wss when a TLS-terminating
 * reverse proxy rewrote it to port 80, and rejects disallowed schemes or cross-origin URLs
 * so hub credentials are never forwarded elsewhere.
 */
export const normalizeProxyUrl = (hubUrl: string, rawUrl: string): string | null => {
  try {
    const hub = new URL(hubUrl);
    const target = new URL(rawUrl, hub);
    if (
      target.protocol !== "http:" &&
      target.protocol !== "https:" &&
      target.protocol !== "ws:" &&
      target.protocol !== "wss:"
    ) {
      return null;
    }
    if (hub.protocol === "https:" && target.hostname === hub.hostname) {
      if (target.protocol === "http:" && (target.port === "" || target.port === "80")) {
        target.protocol = "https:";
        target.port = hub.port;
      } else if (target.protocol === "ws:" && (target.port === "" || target.port === "80")) {
        target.protocol = "wss:";
        target.port = hub.port;
      }
    }
    if (!sameOrigin(hubUrl, target.toString())) return null;
    return target.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
};

const stripTomlComment = (line: string): string => {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
};

const parseTomlString = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return null;
};

/** Parses the hub profiles and top-level defaults from `~/.config/farm/config.toml`. */
export const parseFarmConfigToml = (content: string): ParsedFarmConfig => {
  let defaultHub: string | undefined;
  let legacyHub: string | undefined;
  let legacyToken: string | undefined;
  let legacyTokenFile: string | undefined;
  let section: "root" | "other" | { readonly hub: string } = "root";
  const entries = new Map<
    string,
    { url?: string | undefined; token?: string | undefined; tokenFile?: string | undefined }
  >();

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const header = line.slice(1, -1).trim();
      const quoted = /^hubs\.(?:"([^"]+)"|'([^']+)')$/u.exec(header);
      const bare = /^hubs\.([A-Za-z0-9_-]+)$/u.exec(header);
      const hubName = quoted?.[1] ?? quoted?.[2] ?? bare?.[1];
      if (hubName) {
        section = { hub: hubName };
        if (!entries.has(hubName)) entries.set(hubName, {});
      } else {
        section = "other";
      }
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = parseTomlString(line.slice(eq + 1));
    if (value === null) continue;
    if (section === "root") {
      if (key === "default_hub") defaultHub = value.trim() || undefined;
      else if (key === "hub") legacyHub = normalizeHubUrl(value) ?? undefined;
      else if (key === "token") legacyToken = value.trim() || undefined;
      else if (key === "token_file") legacyTokenFile = value.trim() || undefined;
    } else if (section !== "other") {
      const target = entries.get(section.hub)!;
      if (key === "url") {
        const normalized = normalizeHubUrl(value);
        if (normalized) target.url = normalized;
      } else if (key === "token") {
        target.token = value.trim() || undefined;
      } else if (key === "token_file") {
        target.tokenFile = value.trim() || undefined;
      }
    }
  }

  const hubs: Array<ParsedFarmHubProfile> = [];
  for (const [name, entry] of entries) {
    if (!entry.url) continue;
    hubs.push({
      name,
      url: entry.url,
      ...(entry.token ? { token: entry.token } : {}),
      ...(entry.tokenFile ? { tokenFile: entry.tokenFile } : {}),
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

const homeDir = (environment: NodeJS.ProcessEnv): string | null => {
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim();
  return home || null;
};

const expandHome = (filePath: string, environment: NodeJS.ProcessEnv, path: Path.Path): string => {
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    const home = homeDir(environment);
    if (home) return path.join(home, filePath.slice(2));
  }
  return filePath;
};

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
  const explicit = environment.FARM_CONFIG?.trim();
  if (explicit) candidates.push(expandHome(explicit, environment, path));
  const xdg = environment.XDG_CONFIG_HOME?.trim();
  if (xdg) candidates.push(path.join(xdg, "farm", "config.toml"));
  const home = homeDir(environment);
  if (home) {
    candidates.push(path.join(home, ".config", "farm", "config.toml"));
    candidates.push(path.join(home, "Library", "Application Support", "farm", "config.toml"));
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
  const localDir =
    environment.FARM_LOCAL_DIR?.trim() ||
    (homeDir(environment) ? path.join(homeDir(environment)!, ".farm") : null);
  if (!localDir) return null;
  const rawUrl = yield* readTrimmedFile(fs, path.join(localDir, "local.url"));
  const hubUrl = normalizeHubUrl(rawUrl ?? undefined);
  if (!hubUrl) return null;
  const token = yield* readTrimmedFile(fs, path.join(localDir, "local.token"));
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
  const envToken = environment.FARM_TOKEN?.trim();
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
  if (isLoopbackOrigin(hubUrl)) {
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

const executeFarmJson = (
  http: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  timeout: Duration.Input = REQUEST_TIMEOUT,
) =>
  http.execute(request).pipe(
    Effect.flatMap((response) =>
      Effect.gen(function* () {
        if (response.status >= 200 && response.status < 300) {
          return yield* response.json;
        }
        const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        const decoded = decodeApiErrorBody(body);
        const errorBody = Option.isSome(decoded) ? decoded.value : undefined;
        const reason =
          errorBody?.error?.trim() || errorBody?.message?.trim() || `HTTP ${response.status}`;
        return yield* new FarmHttpError({
          status: response.status,
          ...(errorBody?.code ? { code: errorBody.code } : {}),
          reason: truncate(reason, 300),
          ...(errorBody?.hint ? { hint: truncate(errorBody.hint, 200) } : {}),
        });
      }),
    ),
    Effect.scoped,
    Effect.timeout(timeout),
  );

const executeFarmBytes = (
  http: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  timeout: Duration.Input = SCREENSHOT_TIMEOUT,
) =>
  http.execute(request).pipe(
    Effect.flatMap((response) =>
      Effect.gen(function* () {
        if (response.status >= 200 && response.status < 300) {
          const buf = yield* response.arrayBuffer;
          return new Uint8Array(buf);
        }
        const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        const decoded = decodeApiErrorBody(body);
        const errorBody = Option.isSome(decoded) ? decoded.value : undefined;
        return yield* new FarmHttpError({
          status: response.status,
          ...(errorBody?.code ? { code: errorBody.code } : {}),
          reason: truncate(
            errorBody?.error?.trim() || errorBody?.message?.trim() || `HTTP ${response.status}`,
            300,
          ),
          ...(errorBody?.hint ? { hint: truncate(errorBody.hint, 200) } : {}),
        });
      }),
    ),
    Effect.scoped,
    Effect.timeout(timeout),
  );

const isFarmHttpError = Schema.is(FarmHttpError);

/** Formats a hub failure into bounded, actionable text for Settings and the Device panel. */
export const describeHubFailure = (
  cause: unknown,
  hubUrl: string,
  ownerLabel: string,
  hasToken: boolean,
): string => {
  if (Cause.isTimeoutError(cause)) return `Could not reach the Device Farm hub at ${hubUrl}.`;
  if (isFarmHttpError(cause)) {
    if (cause.status === 401 || cause.status === 403) {
      return hasToken
        ? `The Device Farm hub refused the bearer token for ${ownerLabel}.`
        : `The Device Farm hub at ${hubUrl} requires authentication. Connect over Tailscale or add a bearer token in Settings.`;
    }
    if (cause.status === 409) {
      return cause.message;
    }
    if (cause.status >= 500 && cause.reason && cause.reason !== `HTTP ${cause.status}`) {
      return `The Device Farm hub could not complete the request: ${cause.message}`;
    }
    return `The Device Farm hub at ${hubUrl} answered HTTP ${cause.status}${cause.reason && cause.reason !== `HTTP ${cause.status}` ? `: ${cause.reason}` : ""}.`;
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

const toFarmLimits = (
  wire: typeof FarmLeaseLimitsWire.Type | null | undefined,
): DeviceFarmLimits | undefined => {
  if (!wire) return undefined;
  const defaultLeaseMinutes = wire.default_minutes ?? wire.default_lease_minutes ?? undefined;
  const maxLeaseMinutes = wire.max_minutes ?? wire.max_lease_minutes ?? undefined;
  const rawMaxLeases = wire.max_leases ?? wire.max_concurrent_leases ?? undefined;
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
    ...(defaultLeaseMinutes !== undefined
      ? { defaultLeaseMinutes: Math.trunc(defaultLeaseMinutes) }
      : {}),
    ...(maxLeaseMinutes !== undefined ? { maxLeaseMinutes: Math.trunc(maxLeaseMinutes) } : {}),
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

const baseDeviceName = (device: Pick<FarmDeviceWire, "id" | "name" | "model">): string => {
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
  devices: ReadonlyArray<Pick<FarmDeviceWire, "id" | "name" | "model" | "serial">>,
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

/** Checks caller identity, version, fleet counts, and lease limits against a Device Farm hub. */
export const farmIdentity = Effect.fn("FarmDeviceHost.identity")(function* (
  hubUrl: string,
  token: string | null,
) {
  const http = yield* HttpClient.HttpClient;
  const base = normalizeHubUrl(hubUrl);
  if (!base) {
    return yield* new FarmHttpError({
      status: 400,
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
      (cause) => isFarmHttpError(cause) && cause.status === 404,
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
    try {
      const origin = new URL(candidate.hubUrl).origin;
      if (seenOrigins.has(origin)) return;
      seenOrigins.add(origin);
      candidates.push(candidate);
    } catch {
      // Ignore malformed URLs from user config files.
    }
  };

  const envHub = normalizeHubUrl(environment.FARM_HUB);
  if (envHub) {
    pushCandidate({
      name: "FARM_HUB",
      hubUrl: envHub,
      source: "env",
      token: environment.FARM_TOKEN?.trim() || null,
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
        const health = yield* executeFarmJson(
          http,
          HttpClientRequest.get(`${candidate.hubUrl}/healthz`),
          PROBE_TIMEOUT,
        ).pipe(Effect.flatMap(decodeHealth), Effect.option);
        const reachable = Option.isSome(health) && health.value.ok !== false;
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
          ...(Option.isSome(health) && health.value.version
            ? { hubVersion: health.value.version }
            : {}),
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
  const templates = new Map<string, FarmTemplateWire>();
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

  const unavailable = (reason: string, cause?: unknown) =>
    new DeviceHostUnavailableError({
      hostId,
      hostLabel: config.label,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });

  const notifyChange = onChange ? onChange.pipe(Effect.ignore) : Effect.void;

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
    });

  const release = Effect.fn("FarmDeviceHost.release")(function* (lease: Lease) {
    const stopFlag = lease.stopOnRelease ? "true" : "false";
    const result = yield* executeFarmJson(
      http,
      withOptionalBearer(
        HttpClientRequest.delete(
          `${hub}/v1/leases/${encodeURIComponent(lease.leaseId)}?stop=${stopFlag}`,
        ),
        lease.authToken,
      ),
    ).pipe(
      Effect.as("ok" as const),
      Effect.catchIf(
        (cause) => isFarmHttpError(cause) && (cause.status === 404 || cause.status === 410),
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
    const deadline =
      (yield* Clock.currentTimeMillis) +
      Duration.toMillis(Duration.minutes(config.maxLeaseMinutes));
    const extendMinutes = Math.max(5, Math.min(config.maxLeaseMinutes, RENEW_EXTENSION_MINUTES));
    while (true) {
      const left = deadline - (yield* Clock.currentTimeMillis);
      if (left <= 0) break;
      yield* Effect.sleep(Duration.millis(Math.min(left, Duration.toMillis(RENEW_INTERVAL))));
      if ((yield* Clock.currentTimeMillis) >= deadline) break;
      if (!leases.has(lease.leaseId)) return;
      const renewed = yield* executeFarmJson(
        http,
        withOptionalBearer(
          HttpClientRequest.post(
            `${hub}/v1/leases/${encodeURIComponent(lease.leaseId)}/renew`,
          ).pipe(HttpClientRequest.bodyJsonUnsafe({ minutes: extendMinutes })),
          lease.authToken,
        ),
      ).pipe(Effect.result);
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
      if (isFarmHttpError(error) && (error.status === 404 || error.status === 410)) {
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

  const handleSseEvent = Effect.fn("FarmDeviceHost.handleSseEvent")(function* (
    eventName: string,
    data: string,
  ) {
    if (eventName === "lease_changed") {
      const parsed = decodeLeaseChangedEvent(data);
      if (Option.isSome(parsed) && parsed.value.lease_id) {
        const action = parsed.value.action?.trim().toLowerCase() ?? "";
        const lease = leases.get(parsed.value.lease_id);
        if (lease && TERMINAL_LEASE_ACTIONS.has(action)) {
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
      yield* notifyChange;
      return;
    }
    if (
      eventName === "device_changed" ||
      eventName === "agent_changed" ||
      eventName === "queue_changed" ||
      eventName === "lagged"
    ) {
      yield* notifyChange;
    }
  });

  const watchEvents = Effect.fn("FarmDeviceHost.watchEvents")(function* () {
    let backoffMs = 2_000;
    let connectedOnce = false;
    const streamClient = HttpClient.withScope(http);
    while (true) {
      const startedAt = yield* Clock.currentTimeMillis;
      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          const token = yield* currentToken;
          const req = withOptionalBearer(
            HttpClientRequest.get(`${hub}/v1/events`).pipe(
              HttpClientRequest.setHeader("accept", "text/event-stream"),
            ),
            token,
          );
          const response = yield* streamClient
            .execute(req)
            .pipe(Effect.timeout(SSE_CONNECT_TIMEOUT));
          if (response.status === 401 || response.status === 403) {
            return "auth_failed" as const;
          }
          if (response.status < 200 || response.status >= 300) {
            return "retry" as const;
          }
          if (connectedOnce) yield* notifyChange;
          connectedOnce = true;
          let currentEvent = "message";
          let dataLines: Array<string> = [];
          yield* response.stream.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) =>
              Effect.suspend(() => {
                if (line === "") {
                  const eventName = currentEvent;
                  const payload = dataLines.join("\n");
                  currentEvent = "message";
                  dataLines = [];
                  return payload.length > 0 ? handleSseEvent(eventName, payload) : Effect.void;
                }
                if (line.startsWith(":")) return Effect.void;
                if (line.startsWith("event:")) {
                  currentEvent = line.slice(6).trim();
                } else if (line.startsWith("data:")) {
                  dataLines.push(line.slice(5).trimStart());
                }
                return Effect.void;
              }),
            ),
          );
          return "retry" as const;
        }),
      ).pipe(Effect.orElseSucceed(() => "retry" as const));

      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      if (elapsed > 5_000) backoffMs = 2_000;
      const waitMs = outcome === "auth_failed" ? 60_000 : backoffMs;
      backoffMs = Math.min(backoffMs * 2, 30_000);
      yield* Effect.sleep(Duration.millis(waitMs));
    }
  });

  const loadFleet = Effect.fn("FarmDeviceHost.loadFleet")(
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
          yield* forget(lease);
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
        const caps = device.capabilities ?? undefined;
        const farm: DeviceFarmMetadata = {
          ...(device.driver ? { driver: device.driver } : {}),
          ...(device.agent ? { agentId: device.agent } : {}),
          ...(device.model ? { model: device.model } : {}),
          ...(device.state ? { state: device.state } : {}),
          ...(caps?.agent_device !== undefined ? { agentDevice: caps.agent_device } : {}),
          ...(caps?.stream !== undefined ? { stream: caps.stream } : {}),
          ...(caps?.mjpeg !== undefined ? { mjpeg: caps.mjpeg } : {}),
          ...(caps?.screenshot !== undefined ? { screenshot: caps.screenshot } : {}),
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

      // Fall back to on-demand catalog templates only for platforms with zero enrolled devices.
      const missingPlatforms = (["ios", "android"] as const).filter(
        (platform) =>
          !seenPlatformsOnline.has(platform) &&
          !leasedByOthersPlatforms.has(platform) &&
          ![...leases.values()].some((lease) => lease.platform === platform),
      );
      const nextTemplates = new Map<string, FarmTemplateWire>();
      if (missingPlatforms.length > 0) {
        const catalogOpt = yield* executeFarmJson(
          http,
          withOptionalBearer(HttpClientRequest.get(`${hub}/v1/catalog`), token),
          PROBE_TIMEOUT,
        ).pipe(Effect.flatMap(decodeCatalog), Effect.option);
        if (Option.isSome(catalogOpt)) {
          const byModel = new Map<string, FarmTemplateWire>();
          for (const tpl of catalogOpt.value.templates ?? []) {
            if (tpl.platform !== "ios" && tpl.platform !== "android") continue;
            if (!missingPlatforms.includes(tpl.platform)) continue;
            if (tpl.class && tpl.class !== "phone" && tpl.class !== "tablet") continue;
            if (tpl.agents && tpl.agents.length === 0) continue;
            const key = `${tpl.platform}:${tpl.model}`;
            const prev = byModel.get(key);
            if (
              !prev ||
              (tpl.os_version ?? "").localeCompare(prev.os_version ?? "", "en", { numeric: true }) >
                0
            ) {
              byModel.set(key, tpl);
            }
          }
          for (const tpl of byModel.values()) {
            const platform = tpl.platform as DevicePlatform;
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

      const activeLeases: Array<DeviceHost.HostDevice> = [...leases.values()].map((lease) => ({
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
      }));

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

    const isTemplate = device.id.startsWith(TEMPLATE_PREFIX);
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
    const requestAgentDevice = template ? true : device.farm?.agentDevice === true;

    const payload: Record<string, unknown> = template
      ? {
          platform: template.platform,
          kind: "virtual",
          model: template.model,
          ...(template.os_version ? { os: template.os_version } : {}),
          ...(template.image_tag ? { image_tag: template.image_tag } : {}),
          minutes: config.maxLeaseMinutes,
          sticky: false,
          // Never send ephemeral: true: devicefarm picks enrolled simulators and runs simctl delete
          // on release for ephemeral leases. stopOnRelease handles shutdown safely via ?stop=true.
          ephemeral: false,
          agent_device: true,
          ...(template.platform === "ios" ? { mode: config.iosMode } : {}),
          purpose,
          wait: 0,
        }
      : {
          device: device.id,
          minutes: config.maxLeaseMinutes,
          sticky: config.sticky,
          // Never mark enrolled simulators ephemeral: on release, devicefarm runs `simctl delete`
          // for ephemeral leases. `stopOnRelease` instead sends `?stop=true` on DELETE.
          ephemeral: false,
          agent_device: requestAgentDevice,
          ...(device.platform === "ios" && !device.physical ? { mode: config.iosMode } : {}),
          purpose,
          wait: 0,
        };

    // Keep POST /v1/leases interruptible while waiting on the hub, then register (or release if
    // stopped) uninterruptibly so an interrupt right after the response never orphans a hub lease.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const leaseView = yield* restore(
          executeFarmJson(
            http,
            withOptionalBearer(
              HttpClientRequest.post(`${hub}/v1/leases`).pipe(
                HttpClientRequest.setHeader("idempotency-key", idempotencyKey),
                HttpClientRequest.bodyJsonUnsafe(payload),
              ),
              token,
            ),
            OPEN_TIMEOUT,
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
            const reason = describeHubFailure(cause, hub, config.label, token !== null);
            return new DeviceBootError({
              hostId,
              deviceId: device.id,
              reason: Cause.isTimeoutError(cause) ? "timeout" : "launch_failed",
              diagnostics: truncate(reason, 1_997),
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

        const opened: Lease = {
          leaseId: leaseView.id,
          farmDeviceId: leaseView.device_id,
          platform:
            leaseView.platform === "ios" || leaseView.platform === "android"
              ? leaseView.platform
              : device.platform,
          physical: device.physical,
          name: device.name || leaseView.device_name || leaseView.device_id,
          version: device.version,
          driver: device.farm?.driver,
          agentId: device.farm?.agentId,
          model: device.farm?.model,
          stream: access ? Boolean(access.stream_url) : (device.farm?.stream ?? true),
          mjpeg: access ? Boolean(access.mjpeg_url) : (device.farm?.mjpeg ?? true),
          screenshot: access ? Boolean(access.screenshot_url) : (device.farm?.screenshot ?? true),
          agentDevice: Boolean(agentDeviceUrl && agentDeviceToken),
          stopOnRelease: template ? true : !device.physical && config.stopOnRelease,
          streamUrl,
          mjpegUrl,
          inputWsUrl,
          screenshotUrl,
          agentDeviceUrl,
          agentDeviceToken,
          authToken: token,
          expiresAt: toIsoExpiry(leaseView.expires_at),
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
        yield* FiberMap.run(keepAlive, opened.leaseId, renewLoop(opened));
        const duration = (yield* Clock.currentTimeMillis) - startedMs;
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

  const screenshotLease = Effect.fn("FarmDeviceHost.screenshot")(function* (lease: Lease) {
    const url = new URL(lease.screenshotUrl);
    if (!url.searchParams.has("format")) url.searchParams.set("format", "png");
    const targetUrl = url.toString();
    const bearer = leaseBearerForUrl(lease, targetUrl);
    const bytes = yield* executeFarmBytes(
      http,
      withOptionalBearer(HttpClientRequest.get(targetUrl), bearer),
      SCREENSHOT_TIMEOUT,
    ).pipe(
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
    return bytes;
  });

  const devices: DeviceHost.DeviceOperations = {
    list: loadFleet().pipe(
      Effect.mapError((error) => operationError("list")(error)),
      Effect.map((listed) => ({
        devices: listed,
        detail: undefined,
      })),
    ),
    boot: (device, context) => {
      if (leases.has(device.id)) return Effect.succeed(device.id);
      for (const existing of leases.values()) {
        if (existing.farmDeviceId === device.id) return Effect.succeed(existing.leaseId);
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
    yield* FiberMap.clear(watchers);
    yield* FiberMap.clear(keepAlive);
    yield* Effect.forEach([...leases.values()], release, { discard: true, concurrency: 4 });
    ready = null;
  }).pipe(Effect.ignore);
  yield* Effect.addFinalizer(() => stopAll);

  const platformAvailability = (platform: DevicePlatform) =>
    loadFleet().pipe(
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
