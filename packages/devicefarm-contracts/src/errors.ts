import * as ErrorReporter from "effect/ErrorReporter";
import * as Schema from "effect/Schema";

import { skipNone } from "./serde.ts";

export const FarmErrorCode = Schema.Literals([
  "INVALID_REQUEST",
  "AGENT_DEVICE_DISABLED",
  "UNSUPPORTED_RPC_PROTOCOL",
  "BAD_PATH",
  "BAD_JSON",
  "LEASE_AMBIGUOUS",
  "INVALID_RANGE",
  "UNAUTHORIZED",
  "TAILNET_ONLY",
  "FORBIDDEN",
  "HANDOVER_RESTRICTED",
  "ADMIN_ONLY",
  "LEASE_REQUIRED",
  "RPC_REFUSED",
  "NOT_FOUND",
  "LEASE_NOT_FOUND",
  "DEVICE_NOT_FOUND",
  "AGENT_NOT_FOUND",
  "METHOD_NOT_ALLOWED",
  "LEASE_ID_IN_USE",
  "LEASE_ENDED",
  "DEVICE_GONE",
  "BODY_TOO_LARGE",
  "LIMIT_REACHED",
  "DB_ERROR",
  "INTERNAL_ERROR",
  "PREPARE_FAILED",
  "AGENT_OFFLINE",
  "EMPTY_SCREENSHOT",
  "SCREENSHOT_NOT_PNG",
  "SCREENSHOT_FAILED",
  "LOGS_FAILED",
  "STREAM_UNAVAILABLE",
  "PROXY_HANDSHAKE",
  "PROXY_UPSTREAM",
  "NONE_FREE",
  "SCREENSHOT_TIMEOUT",
  "LOGS_TIMEOUT",
  "IOS_ONLY",
  "INVALID_IOS_DIAG_OP",
  "IOS_DIAG_FAILED",
  "IOS_DIAG_TIMEOUT",
  "IOS_DIAG_TOO_LARGE",
]);
export type FarmErrorCode = typeof FarmErrorCode.Type;

/** Any hub error body, including ones from routes outside the typed API. */
export const ApiErrorBody = Schema.Struct({
  error: Schema.String,
  code: skipNone(Schema.String),
  hint: skipNone(Schema.String),
});
export type ApiErrorBody = typeof ApiErrorBody.Type;

/** The code the ErrorEnvelope middleware writes for an error response that has no body. */
export const envelopeCodeForStatus = (status: number): FarmErrorCode => {
  switch (status) {
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 405:
      return "METHOD_NOT_ALLOWED";
    case 413:
      return "BODY_TOO_LARGE";
    default:
      return status >= 500 ? "INTERNAL_ERROR" : "INVALID_REQUEST";
  }
};

/** The code clients assume when an error body carries none, as the Rust CLI does. */
export const clientCodeForStatus = (status: number): string => {
  switch (status) {
    case 400:
      return "INVALID_REQUEST";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 410:
      return "GONE";
    case 429:
      return "LIMIT_REACHED";
    case 503:
      return "NONE_FREE";
    case 502:
      return "BAD_GATEWAY";
    case 504:
      return "TIMEOUT";
    default:
      return "HTTP_ERROR";
  }
};

const fields = <Code extends Schema.Top>(code: Code) => ({
  error: Schema.String,
  code,
  hint: skipNone(Schema.String),
});

// Each class is a Schema.Error with `_tag` only on the prototype, so `Effect.catchTags` works while
// the wire body stays `{ error, code, hint? }` like the Rust hub's.

export class FarmBadRequest extends Schema.Error<FarmBadRequest>("FarmBadRequest")(
  fields(
    FarmErrorCode.pick([
      "INVALID_REQUEST",
      "AGENT_DEVICE_DISABLED",
      "UNSUPPORTED_RPC_PROTOCOL",
      "BAD_PATH",
      "BAD_JSON",
      "LEASE_AMBIGUOUS",
      "INVALID_RANGE",
      "IOS_ONLY",
      "INVALID_IOS_DIAG_OP",
    ]),
  ),
  { httpApiStatus: 400 },
) {
  get _tag(): "FarmBadRequest" {
    return "FarmBadRequest";
  }
  override get [ErrorReporter.ignore](): boolean {
    return true;
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmUnauthorized extends Schema.Error<FarmUnauthorized>("FarmUnauthorized")(
  fields(FarmErrorCode.pick(["UNAUTHORIZED"])),
  { httpApiStatus: 401 },
) {
  get _tag(): "FarmUnauthorized" {
    return "FarmUnauthorized";
  }
  override get [ErrorReporter.ignore](): boolean {
    return true;
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmForbidden extends Schema.Error<FarmForbidden>("FarmForbidden")(
  fields(
    FarmErrorCode.pick([
      "FORBIDDEN",
      "TAILNET_ONLY",
      "HANDOVER_RESTRICTED",
      "ADMIN_ONLY",
      "LEASE_REQUIRED",
      "RPC_REFUSED",
    ]),
  ),
  { httpApiStatus: 403 },
) {
  get _tag(): "FarmForbidden" {
    return "FarmForbidden";
  }
  override get [ErrorReporter.ignore](): boolean {
    return true;
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmNotFound extends Schema.Error<FarmNotFound>("FarmNotFound")(
  fields(
    FarmErrorCode.pick(["NOT_FOUND", "LEASE_NOT_FOUND", "DEVICE_NOT_FOUND", "AGENT_NOT_FOUND"]),
  ),
  { httpApiStatus: 404 },
) {
  get _tag(): "FarmNotFound" {
    return "FarmNotFound";
  }
  override get [ErrorReporter.ignore](): boolean {
    return true;
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmConflict extends Schema.Error<FarmConflict>("FarmConflict")(
  fields(FarmErrorCode.pick(["LEASE_ID_IN_USE", "LEASE_ENDED"])),
  { httpApiStatus: 409 },
) {
  get _tag(): "FarmConflict" {
    return "FarmConflict";
  }
  override get [ErrorReporter.ignore](): boolean {
    return true;
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmGone extends Schema.Error<FarmGone>("FarmGone")(
  fields(FarmErrorCode.pick(["LEASE_ENDED", "DEVICE_GONE"])),
  { httpApiStatus: 410 },
) {
  get _tag(): "FarmGone" {
    return "FarmGone";
  }
  override get [ErrorReporter.ignore](): boolean {
    return true;
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmPayloadTooLarge extends Schema.Error<FarmPayloadTooLarge>("FarmPayloadTooLarge")(
  fields(FarmErrorCode.pick(["BODY_TOO_LARGE", "IOS_DIAG_TOO_LARGE"])),
  { httpApiStatus: 413 },
) {
  get _tag(): "FarmPayloadTooLarge" {
    return "FarmPayloadTooLarge";
  }
  override get [ErrorReporter.ignore](): boolean {
    return true;
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmLimitReached extends Schema.Error<FarmLimitReached>("FarmLimitReached")(
  fields(FarmErrorCode.pick(["LIMIT_REACHED"])),
  { httpApiStatus: 429 },
) {
  get _tag(): "FarmLimitReached" {
    return "FarmLimitReached";
  }
  override get [ErrorReporter.ignore](): boolean {
    return true;
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmInternalError extends Schema.Error<FarmInternalError>("FarmInternalError")(
  fields(FarmErrorCode.pick(["INTERNAL_ERROR", "DB_ERROR"])),
  { httpApiStatus: 500 },
) {
  get _tag(): "FarmInternalError" {
    return "FarmInternalError";
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmBadGateway extends Schema.Error<FarmBadGateway>("FarmBadGateway")(
  fields(
    FarmErrorCode.pick([
      "PREPARE_FAILED",
      "AGENT_OFFLINE",
      "EMPTY_SCREENSHOT",
      "SCREENSHOT_NOT_PNG",
      "SCREENSHOT_FAILED",
      "LOGS_FAILED",
      "IOS_DIAG_FAILED",
      "STREAM_UNAVAILABLE",
      "PROXY_HANDSHAKE",
      "PROXY_UPSTREAM",
    ]),
  ),
  { httpApiStatus: 502 },
) {
  get _tag(): "FarmBadGateway" {
    return "FarmBadGateway";
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmNoneFree extends Schema.Error<FarmNoneFree>("FarmNoneFree")(
  fields(FarmErrorCode.pick(["NONE_FREE"])),
  { httpApiStatus: 503 },
) {
  get _tag(): "FarmNoneFree" {
    return "FarmNoneFree";
  }
  override get [ErrorReporter.ignore](): boolean {
    return true;
  }
  override get message(): string {
    return this.error;
  }
}

export class FarmGatewayTimeout extends Schema.Error<FarmGatewayTimeout>("FarmGatewayTimeout")(
  fields(FarmErrorCode.pick(["SCREENSHOT_TIMEOUT", "LOGS_TIMEOUT", "IOS_DIAG_TIMEOUT"])),
  { httpApiStatus: 504 },
) {
  get _tag(): "FarmGatewayTimeout" {
    return "FarmGatewayTimeout";
  }
  override get message(): string {
    return this.error;
  }
}

export type FarmHttpError =
  | FarmBadRequest
  | FarmUnauthorized
  | FarmForbidden
  | FarmNotFound
  | FarmConflict
  | FarmGone
  | FarmPayloadTooLarge
  | FarmLimitReached
  | FarmInternalError
  | FarmBadGateway
  | FarmNoneFree
  | FarmGatewayTimeout;

export const FARM_HTTP_ERRORS = [
  FarmBadRequest,
  FarmUnauthorized,
  FarmForbidden,
  FarmNotFound,
  FarmConflict,
  FarmGone,
  FarmPayloadTooLarge,
  FarmLimitReached,
  FarmInternalError,
  FarmBadGateway,
  FarmNoneFree,
  FarmGatewayTimeout,
] as const;
