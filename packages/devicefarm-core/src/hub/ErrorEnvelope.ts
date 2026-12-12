// oxlint-disable effecttsgo/node-builtin-import -- Reason phrases come from node:http STATUS_CODES, which Node and Bun both provide.
import * as NodeHttp from "node:http";

import {
  type ApiErrorBody,
  envelopeCodeForStatus,
  FARM_HTTP_ERRORS,
  type FarmHttpError,
} from "@onicode/devicefarm-contracts/errors";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

const STATUS_BY_TAG: Readonly<Record<FarmHttpError["_tag"], number>> = {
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

const FARM_HTTP_ERROR_GUARDS: ReadonlyArray<(u: unknown) => boolean> = FARM_HTTP_ERRORS.map(
  (ErrorClass) => Schema.is(ErrorClass),
);

export const isFarmHttpError = (error: unknown): error is FarmHttpError =>
  FARM_HTTP_ERROR_GUARDS.some((guard) => guard(error));

export const statusOf = (error: FarmHttpError): number => STATUS_BY_TAG[error._tag];

export const reasonPhrase = (status: number): string => NodeHttp.STATUS_CODES[status] ?? "Unknown";

export const jsonError = (
  status: number,
  body: ApiErrorBody,
  headers?: Readonly<Record<string, string>>,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(
    JSON.stringify(
      body.hint === undefined
        ? { error: body.error, code: body.code }
        : { error: body.error, code: body.code, hint: body.hint },
    ),
    { status, contentType: "application/json", ...(headers === undefined ? {} : { headers }) },
  );

/** The Rust hub's `{"error","code","hint"?}` body for a typed farm error. */
export const farmErrorResponse = (error: FarmHttpError): HttpServerResponse.HttpServerResponse =>
  jsonError(
    statusOf(error),
    error.hint === undefined
      ? { error: error.error, code: error.code }
      : { error: error.error, code: error.code, hint: error.hint },
  );

export const notFoundResponse = (): HttpServerResponse.HttpServerResponse =>
  jsonError(404, { error: "endpoint not found", code: "NOT_FOUND" });

const isSqlError = (defect: unknown): boolean =>
  SqlError.isSqlError(defect) ||
  (typeof defect === "object" && defect !== null && "_tag" in defect && defect._tag === "SqlError");

const isClientSchemaError = (error: unknown): boolean =>
  HttpApiError.HttpApiSchemaError.is(error) &&
  error.kind !== "Body" &&
  error.kind !== "ResponseHeaders";

const responseForApiError = (error: unknown): HttpServerResponse.HttpServerResponse | undefined => {
  if (HttpApiError.HttpApiPayloadTooLarge.is(error)) {
    return jsonError(413, { error: reasonPhrase(413), code: "BODY_TOO_LARGE" });
  }
  if (HttpApiError.HttpApiSchemaError.is(error)) {
    return isClientSchemaError(error)
      ? jsonError(400, { error: reasonPhrase(400), code: "INVALID_REQUEST" })
      : jsonError(500, { error: "internal error", code: "INTERNAL_ERROR" });
  }
  return undefined;
};

const isReportableDie = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.some(
    (reason) =>
      reason._tag === "Die" &&
      !HttpServerResponse.isHttpServerResponse(reason.defect) &&
      !isClientSchemaError(reason.defect) &&
      !HttpApiError.HttpApiPayloadTooLarge.is(reason.defect),
  );

const responseForCause = (cause: Cause.Cause<unknown>): HttpServerResponse.HttpServerResponse => {
  for (const reason of cause.reasons) {
    if (reason._tag === "Fail") {
      const error = reason.error;
      if (isFarmHttpError(error)) return farmErrorResponse(error);
      if (HttpServerResponse.isHttpServerResponse(error)) return error;
      const apiErr = responseForApiError(error);
      if (apiErr !== undefined) return apiErr;
      if (error instanceof HttpServerError.HttpServerError) {
        const inner = error.reason;
        if (inner._tag === "RouteNotFound") return notFoundResponse();
        if (inner._tag === "RequestParseError") {
          return inner.reason === "BodyTooLarge"
            ? jsonError(413, { error: reasonPhrase(413), code: "BODY_TOO_LARGE" })
            : jsonError(400, { error: reasonPhrase(400), code: "INVALID_REQUEST" });
        }
      }
    } else if (reason._tag === "Die") {
      if (HttpServerResponse.isHttpServerResponse(reason.defect)) return reason.defect;
      const apiErr = responseForApiError(reason.defect);
      if (apiErr !== undefined) return apiErr;
      if (isSqlError(reason.defect)) {
        return jsonError(500, { error: "database error", code: "DB_ERROR" });
      }
    }
  }
  return jsonError(500, { error: "internal error", code: "INTERNAL_ERROR" });
};

/** A response of status ≥ 400 without a body gets `{"error":<reason phrase>,"code":<by status>}`. */
export const envelopeEmpty = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  if (response.status < 400 || response.body._tag !== "Empty") return response;
  const status = response.status;
  return HttpServerResponse.setBody(
    response,
    HttpServerResponse.text(
      JSON.stringify({ error: reasonPhrase(status), code: envelopeCodeForStatus(status) }),
      { contentType: "application/json" },
    ).body,
  );
};

/**
 * Every failure the app leaves becomes a JSON error body, and every empty error response gets
 * one. Interruption still propagates so the client-abort bookkeeping keeps working.
 */
export const middleware = <E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  app.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.as(
            isReportableDie(cause) ? Effect.logError("hub request failed", cause) : Effect.void,
            responseForCause(cause),
          ),
    ),
    Effect.map(envelopeEmpty),
  );
