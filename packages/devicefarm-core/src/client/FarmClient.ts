import {
  AgentDeviceHeader,
  AgentDeviceProxyHealth,
  RPC_PROTOCOL_VERSION,
} from "@onicode/devicefarm-contracts/agentDevice";
import { DeviceFarmApi, IDEMPOTENCY_KEY_HEADER } from "@onicode/devicefarm-contracts/api";
import {
  ApiErrorBody,
  clientCodeForStatus,
  FarmBadGateway,
  FarmBadRequest,
  FarmConflict,
  FarmForbidden,
  FarmGatewayTimeout,
  FarmGone,
  type FarmHttpError,
  FarmInternalError,
  FarmLimitReached,
  FarmNoneFree,
  FarmNotFound,
  FarmPayloadTooLarge,
  FarmUnauthorized,
} from "@onicode/devicefarm-contracts/errors";
import {
  iosDiagContentType,
  IosDiagOp,
  type IosDiagOp as IosDiagOpType,
} from "@onicode/devicefarm-contracts/iosDiag";
import { sniffImage, type ImageContentType } from "@onicode/devicefarm-contracts/serveSim";
import {
  type Access,
  type AuditEntry,
  type CatalogView,
  type DeviceView,
  type HandoverResponse,
  HUB_EVENT_LAGGED,
  HubEvent,
  type IdentityView,
  Lagged,
  type LeaseRequest,
  type LeaseView,
  type QueueView,
  type ReleaseRunResponse,
  type StatusView,
  type Usage,
  type WhoAmI,
} from "@onicode/devicefarm-contracts/views";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { nonEmptyTrimmed, normalizeHubUrl, normalizeProxyUrl, urlencode } from "./url.ts";

export const SSE_RECONNECT_BACKOFF_SECONDS = [1, 2, 5, 15, 30] as const;

export class FarmHttpResponseError extends Schema.TaggedError<FarmHttpResponseError>()(
  "FarmHttpResponseError",
  {
    status: Schema.Int,
    code: Schema.String,
    error: Schema.String,
    hint: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.hint !== undefined
      ? `${this.status} (${this.code}): ${this.error} (hint: ${this.hint})`
      : `${this.status} (${this.code}): ${this.error}`;
  }
}

export class FarmTransportError extends Schema.TaggedError<FarmTransportError>()(
  "FarmTransportError",
  {
    operation: Schema.String,
    reason: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason !== undefined) {
      return `${this.operation}: ${this.reason}`;
    }
    if (this.cause instanceof Error) {
      return `${this.operation}: ${this.cause.message}`;
    }
    if (this.cause !== undefined) {
      return `${this.operation}: ${String(this.cause)}`;
    }
    return this.operation;
  }
}

export class FarmConfigError extends Schema.TaggedError<FarmConfigError>()("FarmConfigError", {
  reason: Schema.String,
  hint: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.hint !== undefined ? `${this.reason} (hint: ${this.hint})` : this.reason;
  }
}

export class FarmAgentDeviceRpcError extends Schema.TaggedError<FarmAgentDeviceRpcError>()(
  "FarmAgentDeviceRpcError",
  {
    status: Schema.Int,
    code: Schema.String,
    error: Schema.String,
    method: Schema.String,
  },
) {
  override get message(): string {
    return `${this.status} (${this.code}): ${this.error}`;
  }
}

export type FarmClientError =
  | FarmHttpError
  | FarmHttpResponseError
  | FarmTransportError
  | FarmConfigError
  | FarmAgentDeviceRpcError;

const FARM_HTTP_ERROR_TAGS = new Set<string>([
  "FarmBadRequest",
  "FarmUnauthorized",
  "FarmForbidden",
  "FarmNotFound",
  "FarmConflict",
  "FarmGone",
  "FarmPayloadTooLarge",
  "FarmLimitReached",
  "FarmInternalError",
  "FarmBadGateway",
  "FarmNoneFree",
  "FarmGatewayTimeout",
]);

const HTTP_STATUS_BY_TAG: Readonly<Record<FarmHttpError["_tag"], number>> = {
  FarmBadRequest: 400,
  FarmUnauthorized: 401,
  FarmForbidden: 403,
  FarmNotFound: 404,
  FarmConflict: 409,
  FarmGone: 410,
  FarmPayloadTooLarge: 413,
  FarmLimitReached: 429,
  FarmInternalError: 500,
  FarmBadGateway: 502,
  FarmNoneFree: 503,
  FarmGatewayTimeout: 504,
};

export const isFarmHttpError = (value: unknown): value is FarmHttpError =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  typeof value._tag === "string" &&
  FARM_HTTP_ERROR_TAGS.has(value._tag);

export const farmErrorStatus = (err: FarmClientError): number => {
  if (isFarmHttpError(err)) {
    return HTTP_STATUS_BY_TAG[err._tag];
  }
  switch (err._tag) {
    case "FarmHttpResponseError":
    case "FarmAgentDeviceRpcError":
      return err.status;
    case "FarmTransportError":
    case "FarmConfigError":
      return 0;
  }
};

export const farmErrorCode = (err: FarmClientError): string => {
  if (isFarmHttpError(err)) {
    return err.code;
  }
  switch (err._tag) {
    case "FarmHttpResponseError":
    case "FarmAgentDeviceRpcError":
      return err.code;
    case "FarmConfigError":
      return "CONFIG_ERROR";
    case "FarmTransportError":
      return "TRANSPORT_ERROR";
  }
};

export const farmErrorHint = (err: FarmClientError): string | undefined => {
  if (isFarmHttpError(err)) {
    return err.hint;
  }
  switch (err._tag) {
    case "FarmHttpResponseError":
    case "FarmConfigError":
      return err.hint;
    case "FarmTransportError":
    case "FarmAgentDeviceRpcError":
      return undefined;
  }
};

export const isNotFoundError = (err: FarmClientError): boolean => farmErrorStatus(err) === 404;

export const isUnauthorizedError = (err: FarmClientError): boolean => farmErrorStatus(err) === 401;

export const isGoneError = (err: FarmClientError): boolean =>
  farmErrorStatus(err) === 410 || farmErrorCode(err) === "LEASE_ENDED";

export const farmErrorExitCode = (err: FarmClientError): number => {
  const status = farmErrorStatus(err);
  const code = farmErrorCode(err);
  if ((status === 0 && code === "CONFIG_ERROR") || status === 400) return 2;
  if (status === 0) return 16;
  if (status === 401 || code === "UNAUTHORIZED") return 12;
  if (
    status === 403 ||
    code === "FORBIDDEN" ||
    code === "ADMIN_ONLY" ||
    code === "HANDOVER_RESTRICTED"
  ) {
    return 13;
  }
  if (
    status === 404 ||
    code === "NOT_FOUND" ||
    code === "LEASE_NOT_FOUND" ||
    code === "DEVICE_NOT_FOUND" ||
    code === "AGENT_NOT_FOUND"
  ) {
    return 10;
  }
  if (status === 409 || status === 410 || code === "LEASE_ENDED" || code === "LEASE_ID_IN_USE") {
    return 14;
  }
  if (status === 429 || status === 503 || code === "LIMIT_REACHED" || code === "NONE_FREE") {
    return 11;
  }
  return 1;
};

export const formatFarmError = (err: FarmClientError): string => {
  const status = farmErrorStatus(err);
  const code = farmErrorCode(err);
  const hint = farmErrorHint(err);
  const baseMsg = isFarmHttpError(err)
    ? err.error
    : err._tag === "FarmHttpResponseError" || err._tag === "FarmAgentDeviceRpcError"
      ? err.error
      : err._tag === "FarmConfigError"
        ? err.reason
        : err.message;
  const prefix = status > 0 ? `${status} (${code}): ${baseMsg}` : `${code}: ${baseMsg}`;
  return hint !== undefined ? `${prefix} (hint: ${hint})` : prefix;
};

export interface LeaseRequestInput {
  readonly platform?: string | null | undefined;
  readonly kind?: string | null | undefined;
  readonly class?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly min_os?: number | null | undefined;
  readonly os?: string | null | undefined;
  readonly device?: string | null | undefined;
  readonly minutes?: number | null | undefined;
  readonly sticky?: boolean | null | undefined;
  readonly wait?: number | null | undefined;
  readonly purpose?: string | null | undefined;
  readonly agent_device?: boolean | undefined;
  readonly mode?: LeaseRequest["mode"] | undefined;
  readonly except?: ReadonlyArray<string> | undefined;
  readonly baseline?: string | null | undefined;
  readonly image_tag?: string | null | undefined;
  readonly requires?: ReadonlyArray<string> | undefined;
  readonly ephemeral?: boolean | undefined;
  readonly run_id?: string | null | undefined;
  readonly label?: string | null | undefined;
  readonly lease_id?: string | null | undefined;
  readonly requester?: string | null | undefined;
  readonly exclude_devices?: ReadonlyArray<string> | undefined;
}

export const makeLeaseRequest = (input?: LeaseRequestInput): LeaseRequest => ({
  platform: input?.platform ?? null,
  kind: input?.kind ?? null,
  class: input?.class ?? null,
  model: input?.model ?? null,
  min_os: input?.min_os ?? null,
  os: input?.os ?? null,
  device: input?.device ?? null,
  minutes: input?.minutes ?? null,
  sticky: input?.sticky ?? null,
  wait: input?.wait ?? null,
  purpose: input?.purpose ?? null,
  agent_device: input?.agent_device ?? false,
  mode: input?.mode ?? null,
  except: input?.except !== undefined ? [...input.except] : [],
  baseline: input?.baseline ?? null,
  image_tag: input?.image_tag ?? null,
  requires: input?.requires !== undefined ? [...input.requires] : [],
  ephemeral: input?.ephemeral ?? false,
  run_id: input?.run_id ?? null,
  label: input?.label ?? null,
  lease_id: input?.lease_id ?? null,
  requester: input?.requester ?? null,
  exclude_devices: input?.exclude_devices !== undefined ? [...input.exclude_devices] : [],
});

export interface LeaseListFilter {
  readonly all?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  readonly principal?: string | undefined;
  readonly device?: string | undefined;
}

export interface AuditFilter {
  readonly limit?: number | undefined;
  readonly principal?: string | undefined;
  readonly device?: string | undefined;
  readonly lease?: string | undefined;
  readonly action?: string | undefined;
  readonly before?: number | undefined;
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  readonly q?: string | undefined;
}

export interface UsageFilter {
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  readonly bucket?: number | undefined;
}

export interface LeaseScreenshotOptions {
  readonly format?: "png" | "jpeg" | "jpg" | undefined;
  readonly token?: string | undefined;
  readonly bearerToken?: string | undefined;
}

export interface LeaseLogsOptions {
  readonly lines?: number | undefined;
  readonly filter?: string | undefined;
  readonly token?: string | undefined;
  readonly bearerToken?: string | undefined;
}

export interface LeaseIosDiagOptions {
  readonly token?: string | undefined;
  readonly bearerToken?: string | undefined;
}

export interface IosDiagResult {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface ScreenshotResult {
  readonly bytes: Uint8Array;
  readonly mimeType: ImageContentType;
}

export interface AgentDeviceRpcOptions {
  readonly checked?: boolean | undefined;
  readonly timeout?: Duration.Input | undefined;
}

export interface EventsOptions {
  readonly lastEventId?: string | undefined;
}

export interface EventsReconnectOptions extends EventsOptions {
  readonly backoffSeconds?: ReadonlyArray<number> | undefined;
  readonly maxReconnects?: number | undefined;
  readonly failOnAuthError?: boolean | undefined;
  readonly onReconnectError?:
    | ((error: FarmClientError, attempt: number, delaySeconds: number) => void)
    | undefined;
}

export type FarmSseMessage =
  | { readonly _tag: "Event"; readonly id: string | undefined; readonly event: HubEvent }
  | { readonly _tag: "Lagged"; readonly skipped: number };

const decodeApiErrorBodyFromJson = Schema.decodeUnknownResult(Schema.fromJsonString(ApiErrorBody));
const decodeBadRequest = Schema.decodeUnknownResult(FarmBadRequest);
const decodeUnauthorized = Schema.decodeUnknownResult(FarmUnauthorized);
const decodeForbidden = Schema.decodeUnknownResult(FarmForbidden);
const decodeNotFound = Schema.decodeUnknownResult(FarmNotFound);
const decodeConflict = Schema.decodeUnknownResult(FarmConflict);
const decodeGone = Schema.decodeUnknownResult(FarmGone);
const decodePayloadTooLarge = Schema.decodeUnknownResult(FarmPayloadTooLarge);
const decodeLimitReached = Schema.decodeUnknownResult(FarmLimitReached);
const decodeInternalError = Schema.decodeUnknownResult(FarmInternalError);
const decodeBadGateway = Schema.decodeUnknownResult(FarmBadGateway);
const decodeNoneFree = Schema.decodeUnknownResult(FarmNoneFree);
const decodeGatewayTimeout = Schema.decodeUnknownResult(FarmGatewayTimeout);
const decodeHubEventJson = Schema.decodeUnknownResult(Schema.fromJsonString(HubEvent));
const decodeLaggedJson = Schema.decodeUnknownResult(Schema.fromJsonString(Lagged));
const decodeProxyHealth = Schema.decodeUnknownResult(AgentDeviceProxyHealth);

const decodeContractErrorForStatus = (
  status: number,
  candidate: { readonly error: string; readonly code: string; readonly hint?: string | undefined },
): FarmHttpError | undefined => {
  const payload =
    candidate.hint !== undefined
      ? { error: candidate.error, code: candidate.code, hint: candidate.hint }
      : { error: candidate.error, code: candidate.code };
  let decoded: Result.Result<FarmHttpError, Schema.SchemaError>;
  switch (status) {
    case 400:
      decoded = decodeBadRequest(payload);
      break;
    case 401:
      decoded = decodeUnauthorized(payload);
      break;
    case 403:
      decoded = decodeForbidden(payload);
      break;
    case 404:
      decoded = decodeNotFound(payload);
      break;
    case 409:
      decoded = decodeConflict(payload);
      break;
    case 410:
      decoded = decodeGone(payload);
      break;
    case 413:
      decoded = decodePayloadTooLarge(payload);
      break;
    case 429:
      decoded = decodeLimitReached(payload);
      break;
    case 500:
      decoded = decodeInternalError(payload);
      break;
    case 502:
      decoded = decodeBadGateway(payload);
      break;
    case 503:
      decoded = decodeNoneFree(payload);
      break;
    case 504:
      decoded = decodeGatewayTimeout(payload);
      break;
    default:
      return undefined;
  }
  return Result.isSuccess(decoded) ? decoded.success : undefined;
};

const parseHttpErrorResponse = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const raw = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  const parsed = decodeApiErrorBodyFromJson(raw);
  const errorText = Result.isSuccess(parsed)
    ? parsed.success.error
    : raw.trim().length > 0
      ? raw.trim()
      : `HTTP ${response.status}`;
  const code = Result.isSuccess(parsed)
    ? (parsed.success.code ?? clientCodeForStatus(response.status))
    : clientCodeForStatus(response.status);
  const hint = Result.isSuccess(parsed) ? parsed.success.hint : undefined;

  const contractErr = decodeContractErrorForStatus(response.status, {
    error: errorText,
    code,
    hint,
  });
  if (contractErr !== undefined) {
    return contractErr;
  }
  return new FarmHttpResponseError({
    status: response.status,
    code,
    error: errorText,
    ...(hint !== undefined ? { hint } : {}),
  });
});

const mapEndpointError = (operation: string) =>
  Effect.fnUntraced(function* (
    error: FarmHttpError | HttpClientError.HttpClientError | Schema.SchemaError,
  ): Effect.fn.Return<never, FarmClientError> {
    if (isFarmHttpError(error)) {
      return yield* error;
    }
    if (HttpClientError.isHttpClientError(error)) {
      const response = error.response;
      if (response !== undefined && response.status >= 400) {
        const mapped = yield* parseHttpErrorResponse(response);
        return yield* mapped;
      }
      return yield* new FarmTransportError({ operation, cause: error });
    }
    return yield* new FarmTransportError({ operation, cause: error });
  });

const normalizeOptUrl = (baseUrl: string, url: string | null): string | null =>
  url === null ? null : normalizeProxyUrl(baseUrl, url);

const normalizeUndefUrl = (baseUrl: string, url: string | undefined): string | undefined =>
  url === undefined ? undefined : normalizeProxyUrl(baseUrl, url);

export const normalizeLeaseAccess = (baseUrl: string, lease: LeaseView): LeaseView => {
  if (lease.access === null) return lease;
  const a = lease.access;
  const streamUrl = normalizeUndefUrl(baseUrl, a.stream_url);
  const mjpegUrl = normalizeUndefUrl(baseUrl, a.mjpeg_url);
  const inputWsUrl = normalizeUndefUrl(baseUrl, a.input_ws_url);
  const screenshotUrl = normalizeUndefUrl(baseUrl, a.screenshot_url);
  return {
    ...lease,
    access: {
      ...a,
      agent_device_url: normalizeOptUrl(baseUrl, a.agent_device_url),
      ...(streamUrl !== undefined ? { stream_url: streamUrl } : {}),
      ...(mjpegUrl !== undefined ? { mjpeg_url: mjpegUrl } : {}),
      ...(inputWsUrl !== undefined ? { input_ws_url: inputWsUrl } : {}),
      ...(screenshotUrl !== undefined ? { screenshot_url: screenshotUrl } : {}),
    },
  };
};

export const normalizeHandover = (baseUrl: string, resp: HandoverResponse): HandoverResponse => {
  const adUrl = normalizeUndefUrl(baseUrl, resp.agent_device_url);
  const streamUrl = normalizeUndefUrl(baseUrl, resp.stream_url);
  const mjpegUrl = normalizeUndefUrl(baseUrl, resp.mjpeg_url);
  const inputWsUrl = normalizeUndefUrl(baseUrl, resp.input_ws_url);
  return {
    ...resp,
    ...(adUrl !== undefined ? { agent_device_url: adUrl } : {}),
    ...(streamUrl !== undefined ? { stream_url: streamUrl } : {}),
    ...(mjpegUrl !== undefined ? { mjpeg_url: mjpegUrl } : {}),
    ...(inputWsUrl !== undefined ? { input_ws_url: inputWsUrl } : {}),
  };
};

const isJsonRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseSseTextStream = <E>(
  source: Stream.Stream<string, E>,
): Stream.Stream<Sse.Event, E | Sse.SseError> =>
  Stream.suspend(() => {
    const buffer: Array<Sse.Event> = [];
    const parser = Sse.makeParser((ev) => {
      if (ev._tag === "Event") {
        buffer.push(ev);
      }
    });
    return source.pipe(
      Stream.flatMap((chunk) => {
        const err = parser.feed(chunk);
        const emitted = buffer.splice(0, buffer.length);
        if (err !== undefined) {
          return emitted.length > 0
            ? Stream.concat(Stream.fromIterable(emitted), Stream.fail(err))
            : Stream.fail(err);
        }
        return Stream.fromIterable(emitted);
      }),
    );
  });

const decodeSseMessage = (ev: Sse.Event): Result.Result<FarmSseMessage, void> => {
  if (ev.event === HUB_EVENT_LAGGED) {
    const lagged = decodeLaggedJson(ev.data);
    return Result.succeed({
      _tag: "Lagged",
      skipped: Result.isSuccess(lagged) ? lagged.success.skipped : 0,
    });
  }
  const hubEvent = decodeHubEventJson(ev.data);
  if (Result.isFailure(hubEvent)) {
    return Result.fail(undefined);
  }
  return Result.succeed({
    _tag: "Event",
    id: ev.id,
    event: hubEvent.success,
  });
};

let rpcSequence = 0;

export interface FarmClientOptions {
  readonly baseUrl: string;
  readonly token?: string | undefined;
}

export interface FarmClientShape {
  readonly baseUrl: string;
  readonly token: string | undefined;
  readonly healthz: () => Effect.Effect<boolean, FarmClientError>;
  readonly whoami: () => Effect.Effect<WhoAmI, FarmClientError>;
  readonly identity: () => Effect.Effect<IdentityView, FarmClientError>;
  readonly status: () => Effect.Effect<StatusView, FarmClientError>;
  readonly catalog: () => Effect.Effect<CatalogView, FarmClientError>;
  readonly queue: () => Effect.Effect<QueueView, FarmClientError>;
  readonly devices: () => Effect.Effect<ReadonlyArray<DeviceView>, FarmClientError>;
  readonly leases: (
    filter?: LeaseListFilter,
  ) => Effect.Effect<ReadonlyArray<LeaseView>, FarmClientError>;
  readonly getLease: (id: string) => Effect.Effect<LeaseView, FarmClientError>;
  readonly createLease: (
    request: LeaseRequestInput,
    options?: { readonly idempotencyKey?: string | undefined },
  ) => Effect.Effect<LeaseView, FarmClientError>;
  readonly renewLease: (
    id: string,
    minutes?: number | null | undefined,
  ) => Effect.Effect<LeaseView, FarmClientError>;
  readonly releaseLease: (
    id: string,
    options?: { readonly stop?: boolean | undefined },
  ) => Effect.Effect<void, FarmClientError>;
  readonly releaseRun: (
    runId: string,
    options?: { readonly stop?: boolean | undefined },
  ) => Effect.Effect<ReleaseRunResponse, FarmClientError>;
  readonly handoverLease: (
    id: string,
    minutes?: number | null | undefined,
  ) => Effect.Effect<HandoverResponse, FarmClientError>;
  readonly disableDevice: (
    id: string,
    note?: string | null | undefined,
  ) => Effect.Effect<void, FarmClientError>;
  readonly enableDevice: (id: string) => Effect.Effect<void, FarmClientError>;
  readonly drainAgent: (
    id: string,
    note?: string | null | undefined,
  ) => Effect.Effect<void, FarmClientError>;
  readonly undrainAgent: (id: string) => Effect.Effect<void, FarmClientError>;
  readonly audit: (
    filter?: AuditFilter,
  ) => Effect.Effect<ReadonlyArray<AuditEntry>, FarmClientError>;
  readonly usage: (filter?: UsageFilter) => Effect.Effect<Usage, FarmClientError>;
  readonly deviceScreenshot: (id: string) => Effect.Effect<ScreenshotResult, FarmClientError>;
  readonly leaseScreenshot: (
    id: string,
    options?: LeaseScreenshotOptions,
  ) => Effect.Effect<ScreenshotResult, FarmClientError>;
  readonly leaseLogs: (
    id: string,
    options?: LeaseLogsOptions,
  ) => Effect.Effect<string, FarmClientError>;
  readonly leaseIosDiag: (
    id: string,
    op: IosDiagOpType,
    options?: LeaseIosDiagOptions,
  ) => Effect.Effect<IosDiagResult, FarmClientError>;
  readonly agentDeviceRpc: (
    access: Access,
    method: string,
    params: unknown,
    options?: AgentDeviceRpcOptions,
  ) => Effect.Effect<unknown, FarmClientError>;
  readonly agentDeviceHealth: (
    access: Access,
  ) => Effect.Effect<AgentDeviceProxyHealth, FarmClientError>;
  readonly events: (options?: EventsOptions) => Stream.Stream<FarmSseMessage, FarmClientError>;
  readonly eventsWithReconnect: (
    options?: EventsReconnectOptions,
  ) => Stream.Stream<FarmSseMessage, FarmClientError>;
}

export class FarmClient extends Context.Service<FarmClient, FarmClientShape>()(
  "@onicode/devicefarm-core/client/FarmClient",
) {}

export const makeFarmClient = Effect.fn("FarmClient.make")(function* (options: FarmClientOptions) {
  const normalized = normalizeHubUrl(options.baseUrl);
  if (Result.isFailure(normalized)) {
    return yield* new FarmConfigError({
      reason: normalized.failure,
      hint: "pass --hub <url>, set FARM_HUB, or configure a hub in ~/.config/farm/config.toml",
    });
  }
  const baseUrl = normalized.success;
  const token = nonEmptyTrimmed(options.token);
  const rawHttp = yield* HttpClient.HttpClient;

  const authedHttp =
    token !== undefined
      ? rawHttp.pipe(
          HttpClient.mapRequest((request) =>
            request.headers.authorization === undefined
              ? HttpClientRequest.bearerToken(request, token)
              : request,
          ),
        )
      : rawHttp;

  const api = yield* HttpApiClient.makeWith(DeviceFarmApi, {
    baseUrl,
    httpClient: authedHttp,
  });

  const executeRaw = Effect.fnUntraced(function* (
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    client: HttpClient.HttpClient,
  ) {
    const response = yield* client
      .execute(request)
      .pipe(Effect.mapError((cause) => new FarmTransportError({ operation, cause })));
    if (response.status < 200 || response.status >= 300) {
      const mapped = yield* parseHttpErrorResponse(response);
      return yield* mapped;
    }
    return response;
  });

  const healthz = Effect.fn("FarmClient.healthz")(function* () {
    const req = HttpClientRequest.get(`${baseUrl}/healthz`);
    yield* executeRaw("GET /healthz", req, authedHttp);
    return true;
  });

  const whoami = Effect.fn("FarmClient.whoami")(function* () {
    return yield* api.identity.whoami().pipe(Effect.catch(mapEndpointError("GET /v1/whoami")));
  });

  const identity = Effect.fn("FarmClient.identity")(function* () {
    return yield* api.identity.identity().pipe(Effect.catch(mapEndpointError("GET /v1/identity")));
  });

  const status = Effect.fn("FarmClient.status")(function* () {
    return yield* api.fleet.status().pipe(Effect.catch(mapEndpointError("GET /v1/status")));
  });

  const catalog = Effect.fn("FarmClient.catalog")(function* () {
    return yield* api.fleet.catalog().pipe(Effect.catch(mapEndpointError("GET /v1/catalog")));
  });

  const queue = Effect.fn("FarmClient.queue")(function* () {
    return yield* api.fleet.queue().pipe(Effect.catch(mapEndpointError("GET /v1/queue")));
  });

  const devices = Effect.fn("FarmClient.devices")(function* () {
    return yield* api.fleet.devices().pipe(Effect.catch(mapEndpointError("GET /v1/devices")));
  });

  const leases = Effect.fn("FarmClient.leases")(function* (filter?: LeaseListFilter) {
    const query = {
      ...(filter?.all === true ? { all: true } : {}),
      ...(filter?.limit !== undefined ? { limit: filter.limit } : {}),
      ...(filter?.from !== undefined ? { from: filter.from } : {}),
      ...(filter?.to !== undefined ? { to: filter.to } : {}),
      ...(filter?.principal !== undefined ? { principal: filter.principal } : {}),
      ...(filter?.device !== undefined ? { device: filter.device } : {}),
    };
    const list = yield* api.leases
      .listLeases({ query })
      .pipe(Effect.catch(mapEndpointError("GET /v1/leases")));
    return list.map((lease) => normalizeLeaseAccess(baseUrl, lease));
  });

  const getLease = Effect.fn("FarmClient.getLease")(function* (id: string) {
    const lease = yield* api.leases
      .getLease({ params: { id } })
      .pipe(Effect.catch(mapEndpointError(`GET /v1/leases/${id}`)));
    return normalizeLeaseAccess(baseUrl, lease);
  });

  const createLease = Effect.fn("FarmClient.createLease")(function* (
    input: LeaseRequestInput,
    opts?: { readonly idempotencyKey?: string | undefined },
  ) {
    const payload = makeLeaseRequest(input);
    const key = nonEmptyTrimmed(opts?.idempotencyKey);
    const lease = yield* api.leases
      .createLease({
        headers: key !== undefined ? { [IDEMPOTENCY_KEY_HEADER]: key } : {},
        payload,
      })
      .pipe(Effect.catch(mapEndpointError("POST /v1/leases")));
    return normalizeLeaseAccess(baseUrl, lease);
  });

  const renewLease = Effect.fn("FarmClient.renewLease")(function* (
    id: string,
    minutes?: number | null | undefined,
  ) {
    const lease = yield* api.leases
      .renewLease({
        params: { id },
        payload: { minutes: minutes ?? null },
      })
      .pipe(Effect.catch(mapEndpointError(`POST /v1/leases/${id}/renew`)));
    return normalizeLeaseAccess(baseUrl, lease);
  });

  const releaseLease = Effect.fn("FarmClient.releaseLease")(function* (
    id: string,
    opts?: { readonly stop?: boolean | undefined },
  ) {
    yield* api.leases
      .releaseLease({
        params: { id },
        query: opts?.stop === true ? { stop: true } : {},
      })
      .pipe(Effect.catch(mapEndpointError(`DELETE /v1/leases/${id}`)));
  });

  const releaseRun = Effect.fn("FarmClient.releaseRun")(function* (
    runId: string,
    opts?: { readonly stop?: boolean | undefined },
  ) {
    return yield* api.leases
      .releaseRun({
        query: {
          run: runId,
          ...(opts?.stop === true ? { stop: true } : {}),
        },
      })
      .pipe(Effect.catch(mapEndpointError("DELETE /v1/leases")));
  });

  const handoverLease = Effect.fn("FarmClient.handoverLease")(function* (
    id: string,
    minutes?: number | null | undefined,
  ) {
    const resp = yield* api.leases
      .handoverLease({
        params: { id },
        payload: { minutes: minutes ?? null },
      })
      .pipe(Effect.catch(mapEndpointError(`POST /v1/leases/${id}/handover`)));
    return normalizeHandover(baseUrl, resp);
  });

  const disableDevice = Effect.fn("FarmClient.disableDevice")(function* (
    id: string,
    note?: string | null | undefined,
  ) {
    yield* api.admin
      .disableDevice({
        params: { id },
        payload: { note: note ?? null },
      })
      .pipe(Effect.catch(mapEndpointError(`POST /v1/devices/${id}/disable`)));
  });

  const enableDevice = Effect.fn("FarmClient.enableDevice")(function* (id: string) {
    yield* api.admin
      .enableDevice({ params: { id } })
      .pipe(Effect.catch(mapEndpointError(`POST /v1/devices/${id}/enable`)));
  });

  const drainAgent = Effect.fn("FarmClient.drainAgent")(function* (
    id: string,
    note?: string | null | undefined,
  ) {
    yield* api.admin
      .drainAgent({
        params: { id },
        payload: { note: note ?? null },
      })
      .pipe(Effect.catch(mapEndpointError(`POST /v1/agents/${id}/drain`)));
  });

  const undrainAgent = Effect.fn("FarmClient.undrainAgent")(function* (id: string) {
    yield* api.admin
      .undrainAgent({ params: { id } })
      .pipe(Effect.catch(mapEndpointError(`POST /v1/agents/${id}/undrain`)));
  });

  const audit = Effect.fn("FarmClient.audit")(function* (filter?: AuditFilter) {
    const query = {
      ...(filter?.limit !== undefined ? { limit: filter.limit } : {}),
      ...(filter?.principal !== undefined ? { principal: filter.principal } : {}),
      ...(filter?.device !== undefined ? { device: filter.device } : {}),
      ...(filter?.lease !== undefined ? { lease: filter.lease } : {}),
      ...(filter?.action !== undefined ? { action: filter.action } : {}),
      ...(filter?.before !== undefined ? { before: filter.before } : {}),
      ...(filter?.from !== undefined ? { from: filter.from } : {}),
      ...(filter?.to !== undefined ? { to: filter.to } : {}),
      ...(filter?.q !== undefined ? { q: filter.q } : {}),
    };
    return yield* api.audit.audit({ query }).pipe(Effect.catch(mapEndpointError("GET /v1/audit")));
  });

  const usage = Effect.fn("FarmClient.usage")(function* (filter?: UsageFilter) {
    const query = {
      ...(filter?.from !== undefined ? { from: filter.from } : {}),
      ...(filter?.to !== undefined ? { to: filter.to } : {}),
      ...(filter?.bucket !== undefined ? { bucket: filter.bucket } : {}),
    };
    return yield* api.audit
      .usage({ query })
      .pipe(Effect.catch(mapEndpointError("GET /v1/stats/usage")));
  });

  const deviceScreenshot = Effect.fn("FarmClient.deviceScreenshot")(function* (id: string) {
    const bytes = yield* api.media
      .deviceScreenshot({ params: { id } })
      .pipe(Effect.catch(mapEndpointError(`GET /v1/devices/${id}/screenshot`)));
    return { bytes, mimeType: sniffImage(bytes) };
  });

  const leaseScreenshot = Effect.fn("FarmClient.leaseScreenshot")(function* (
    id: string,
    opts?: LeaseScreenshotOptions,
  ) {
    const format = opts?.format ?? "png";
    const queryToken = nonEmptyTrimmed(opts?.token);
    const bearer = nonEmptyTrimmed(opts?.bearerToken);
    if (bearer !== undefined) {
      const qs =
        queryToken !== undefined
          ? `format=${urlencode(format)}&token=${urlencode(queryToken)}`
          : `format=${urlencode(format)}`;
      const req = HttpClientRequest.get(
        `${baseUrl}/v1/leases/${urlencode(id)}/screenshot?${qs}`,
      ).pipe(HttpClientRequest.bearerToken(bearer));
      const resp = yield* executeRaw(`GET /v1/leases/${id}/screenshot`, req, rawHttp);
      const buf = yield* resp.arrayBuffer.pipe(
        Effect.mapError(
          (cause) => new FarmTransportError({ operation: "read lease screenshot", cause }),
        ),
      );
      const bytes = new Uint8Array(buf);
      return { bytes, mimeType: sniffImage(bytes) };
    }
    const bytes = yield* api.media
      .leaseScreenshot({
        params: { id },
        query: {
          format,
          ...(queryToken !== undefined ? { token: queryToken } : {}),
        },
      })
      .pipe(Effect.catch(mapEndpointError(`GET /v1/leases/${id}/screenshot`)));
    return { bytes, mimeType: sniffImage(bytes) };
  });

  const leaseLogs = Effect.fn("FarmClient.leaseLogs")(function* (
    id: string,
    opts?: LeaseLogsOptions,
  ) {
    const clampedLines = Math.min(10_000, Math.max(1, Math.trunc(opts?.lines ?? 200)));
    const filter = nonEmptyTrimmed(opts?.filter);
    const queryToken = nonEmptyTrimmed(opts?.token);
    const bearer = nonEmptyTrimmed(opts?.bearerToken);
    if (bearer !== undefined) {
      const params: Array<string> = [`lines=${clampedLines}`];
      if (filter !== undefined) params.push(`filter=${urlencode(filter)}`);
      if (queryToken !== undefined) params.push(`token=${urlencode(queryToken)}`);
      const req = HttpClientRequest.get(
        `${baseUrl}/v1/leases/${urlencode(id)}/logs?${params.join("&")}`,
      ).pipe(HttpClientRequest.bearerToken(bearer));
      const resp = yield* executeRaw(`GET /v1/leases/${id}/logs`, req, rawHttp);
      return yield* resp.text.pipe(
        Effect.mapError((cause) => new FarmTransportError({ operation: "read lease logs", cause })),
      );
    }
    return yield* api.media
      .leaseLogs({
        params: { id },
        query: {
          lines: clampedLines,
          ...(filter !== undefined ? { filter } : {}),
          ...(queryToken !== undefined ? { token: queryToken } : {}),
        },
      })
      .pipe(Effect.catch(mapEndpointError(`GET /v1/leases/${id}/logs`)));
  });

  const encodeIosDiagOp = Schema.encodeEffect(IosDiagOp);

  const leaseIosDiag = Effect.fn("FarmClient.leaseIosDiag")(function* (
    id: string,
    op: IosDiagOpType,
    opts?: LeaseIosDiagOptions,
  ): Effect.fn.Return<IosDiagResult, FarmClientError> {
    const encoded = yield* encodeIosDiagOp(op).pipe(
      Effect.mapError(
        (cause) =>
          new FarmBadRequest({
            code: "INVALID_IOS_DIAG_OP",
            error: `invalid iOS diagnostic op: ${cause.message}`,
          }),
      ),
    );
    const queryToken = nonEmptyTrimmed(opts?.token);
    const bearer = nonEmptyTrimmed(opts?.bearerToken);
    const suffix = queryToken === undefined ? "" : `?token=${urlencode(queryToken)}`;
    let req = yield* HttpClientRequest.post(
      `${baseUrl}/v1/leases/${urlencode(id)}/ios/diag${suffix}`,
    ).pipe(
      HttpClientRequest.bodyJson(encoded),
      Effect.mapError(
        (cause) => new FarmTransportError({ operation: "encode iOS diag request", cause }),
      ),
    );
    if (bearer !== undefined) {
      req = HttpClientRequest.bearerToken(req, bearer);
    }
    const resp = yield* executeRaw(
      `POST /v1/leases/${id}/ios/diag`,
      req,
      bearer !== undefined ? rawHttp : authedHttp,
    );
    const buf = yield* resp.arrayBuffer.pipe(
      Effect.mapError(
        (cause) => new FarmTransportError({ operation: "read iOS diag body", cause }),
      ),
    );
    const contentType = resp.headers["content-type"] ?? iosDiagContentType(op);
    return { bytes: new Uint8Array(buf), contentType };
  });

  const resolveAgentDeviceBase = (access: Access): Result.Result<string, FarmBadRequest> => {
    const raw = nonEmptyTrimmed(access.agent_device_url ?? undefined);
    if (raw === undefined) {
      return Result.fail(
        new FarmBadRequest({
          code: "AGENT_DEVICE_DISABLED",
          error: "lease does not have an agent-device endpoint enabled",
          hint: "create the lease with `agent_device = true` (CLI: `--agent-device`)",
        }),
      );
    }
    return Result.succeed(normalizeProxyUrl(baseUrl, raw).replace(/\/+$/, ""));
  };

  const agentDeviceRpc = Effect.fn("FarmClient.agentDeviceRpc")(function* (
    access: Access,
    method: string,
    params: unknown,
    opts?: AgentDeviceRpcOptions,
  ) {
    const resolvedBase = resolveAgentDeviceBase(access);
    if (Result.isFailure(resolvedBase)) {
      return yield* resolvedBase.failure;
    }
    const suffix = opts?.checked === true ? "/rpc/checked" : "/rpc";
    const url = `${resolvedBase.success}${suffix}`;
    const reqId = ++rpcSequence;
    const authTok = nonEmptyTrimmed(access.agent_device_token ?? undefined) ?? token;

    let req = yield* HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeader(AgentDeviceHeader.rpcProtocol, String(RPC_PROTOCOL_VERSION)),
      HttpClientRequest.bodyJson({
        jsonrpc: "2.0",
        id: reqId,
        method,
        params,
      }),
      Effect.mapError((cause) => new FarmTransportError({ operation: `encode ${suffix}`, cause })),
    );
    if (authTok !== undefined) {
      req = req.pipe(
        HttpClientRequest.bearerToken(authTok),
        HttpClientRequest.setHeader(AgentDeviceHeader.token, authTok),
      );
    }

    const execute = executeRaw(`POST ${url}`, req, rawHttp);
    const resp =
      opts?.timeout !== undefined
        ? yield* execute.pipe(
            Effect.timeoutOrElse({
              duration: opts.timeout,
              orElse: () =>
                Effect.fail(
                  new FarmTransportError({
                    operation: `POST ${url}`,
                    reason: "agent-device RPC request timed out",
                  }),
                ),
            }),
          )
        : yield* execute;

    const payload = yield* resp.json.pipe(
      Effect.mapError(
        (cause) => new FarmTransportError({ operation: "decode agent-device rpc response", cause }),
      ),
    );

    if (isJsonRecord(payload) && payload.error !== undefined && payload.error !== null) {
      const errVal = payload.error;
      const errRec = isJsonRecord(errVal) ? errVal : undefined;
      const rpcCodeNum = typeof errRec?.code === "number" ? errRec.code : undefined;
      const rpcCodeStr = typeof errRec?.code === "string" ? errRec.code : undefined;
      const code =
        rpcCodeNum !== undefined
          ? `JSONRPC_${rpcCodeNum}`
          : (rpcCodeStr ?? "AGENT_DEVICE_RPC_ERROR");
      const message = typeof errRec?.message === "string" ? errRec.message : String(errVal);
      const status =
        rpcCodeNum !== undefined && rpcCodeNum >= -32602 && rpcCodeNum <= -32600 ? 400 : 502;
      return yield* new FarmAgentDeviceRpcError({
        status,
        code,
        error: message,
        method,
      });
    }

    return isJsonRecord(payload) && "result" in payload ? payload.result : payload;
  });

  const agentDeviceHealth = Effect.fn("FarmClient.agentDeviceHealth")(function* (access: Access) {
    const resolvedBase = resolveAgentDeviceBase(access);
    if (Result.isFailure(resolvedBase)) {
      return yield* resolvedBase.failure;
    }
    const url = `${resolvedBase.success}/health`;
    const authTok = nonEmptyTrimmed(access.agent_device_token ?? undefined) ?? token;
    let req = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeader(AgentDeviceHeader.rpcProtocol, String(RPC_PROTOCOL_VERSION)),
    );
    if (authTok !== undefined) {
      req = req.pipe(
        HttpClientRequest.bearerToken(authTok),
        HttpClientRequest.setHeader(AgentDeviceHeader.token, authTok),
      );
    }
    const resp = yield* executeRaw(`GET ${url}`, req, rawHttp);
    const json = yield* resp.json.pipe(
      Effect.mapError(
        (cause) => new FarmTransportError({ operation: "decode agent-device health", cause }),
      ),
    );
    const decoded = decodeProxyHealth(json);
    if (Result.isFailure(decoded)) {
      return yield* new FarmTransportError({
        operation: "decode agent-device health",
        cause: decoded.failure,
      });
    }
    return decoded.success;
  });

  const events = (opts?: EventsOptions): Stream.Stream<FarmSseMessage, FarmClientError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        let req = HttpClientRequest.get(`${baseUrl}/v1/events`).pipe(
          HttpClientRequest.accept("text/event-stream"),
        );
        const lastId = nonEmptyTrimmed(opts?.lastEventId);
        if (lastId !== undefined) {
          req = HttpClientRequest.setHeader(req, "Last-Event-ID", lastId);
        }
        const resp = yield* executeRaw("GET /v1/events", req, authedHttp);
        const textStream = resp.stream.pipe(
          Stream.mapError(
            (cause) => new FarmTransportError({ operation: "GET /v1/events stream", cause }),
          ),
          Stream.decodeText,
        );
        return parseSseTextStream(textStream).pipe(
          Stream.mapError((err) =>
            err._tag === "SseError"
              ? new FarmTransportError({ operation: "decode /v1/events SSE", cause: err })
              : err,
          ),
          Stream.filterMap(decodeSseMessage),
        );
      }),
    );

  const eventsWithReconnect = (
    opts?: EventsReconnectOptions,
  ): Stream.Stream<FarmSseMessage, FarmClientError> =>
    Stream.suspend(() => {
      const schedule =
        opts?.backoffSeconds !== undefined && opts.backoffSeconds.length > 0
          ? opts.backoffSeconds
          : SSE_RECONNECT_BACKOFF_SECONDS;
      let lastEventId = nonEmptyTrimmed(opts?.lastEventId);
      let attempt = 0;

      const nextDelaySeconds = (idx: number): number =>
        schedule[Math.min(idx, schedule.length - 1)] ?? 30;

      const loop = (): Stream.Stream<FarmSseMessage, FarmClientError> =>
        Stream.suspend(() => {
          const single = events({ lastEventId }).pipe(
            Stream.tap((msg) =>
              Effect.sync(() => {
                attempt = 0;
                if (msg._tag === "Event" && msg.id !== undefined) {
                  lastEventId = msg.id;
                }
              }),
            ),
          );

          const onDisconnect = (
            err?: FarmClientError,
          ): Stream.Stream<FarmSseMessage, FarmClientError> => {
            if (
              err !== undefined &&
              opts?.failOnAuthError === true &&
              (isUnauthorizedError(err) || err._tag === "FarmForbidden")
            ) {
              return Stream.fail(err);
            }
            if (opts?.maxReconnects !== undefined && attempt >= opts.maxReconnects) {
              return err !== undefined ? Stream.fail(err) : Stream.empty;
            }
            const delaySecs = nextDelaySeconds(attempt);
            const currentAttempt = attempt;
            attempt += 1;
            const errToReport =
              err ??
              new FarmTransportError({
                operation: "GET /v1/events",
                reason: "SSE stream closed by server",
              });
            return Stream.unwrap(
              Effect.gen(function* () {
                opts?.onReconnectError?.(errToReport, currentAttempt, delaySecs);
                yield* Effect.sleep(Duration.seconds(delaySecs));
                return loop();
              }),
            );
          };

          return single.pipe(
            Stream.concat(Stream.suspend(() => onDisconnect())),
            Stream.catch((err) => onDisconnect(err)),
          );
        });

      return loop();
    });

  return FarmClient.of({
    baseUrl,
    token,
    healthz,
    whoami,
    identity,
    status,
    catalog,
    queue,
    devices,
    leases,
    getLease,
    createLease,
    renewLease,
    releaseLease,
    releaseRun,
    handoverLease,
    disableDevice,
    enableDevice,
    drainAgent,
    undrainAgent,
    audit,
    usage,
    deviceScreenshot,
    leaseScreenshot,
    leaseLogs,
    leaseIosDiag,
    agentDeviceRpc,
    agentDeviceHealth,
    events,
    eventsWithReconnect,
  });
});

export const layer = (
  options: FarmClientOptions,
): Layer.Layer<FarmClient, FarmConfigError, HttpClient.HttpClient> =>
  Layer.effect(FarmClient, makeFarmClient(options));
