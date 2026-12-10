import * as Effect from "effect/Effect";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";

import { jsonError, notFoundResponse, reasonPhrase } from "./ErrorEnvelope.ts";

type Method = "GET" | "POST" | "DELETE";

/** The hub's method routes, to answer 405 with `Allow` like axum. Wildcard routes never 405. */
const ROUTES: ReadonlyArray<readonly [pattern: string, methods: ReadonlyArray<Method>]> = [
  ["/healthz", ["GET"]],
  ["/install.sh", ["GET"]],
  ["/dl/:file", ["GET"]],
  ["/v1/whoami", ["GET"]],
  ["/v1/identity", ["GET"]],
  ["/v1/status", ["GET"]],
  ["/v1/catalog", ["GET"]],
  ["/v1/queue", ["GET"]],
  ["/v1/events", ["GET"]],
  ["/v1/devices", ["GET"]],
  ["/v1/devices/:id/screenshot", ["GET"]],
  ["/v1/devices/:id/disable", ["POST"]],
  ["/v1/devices/:id/enable", ["POST"]],
  ["/v1/agents/:id/drain", ["POST"]],
  ["/v1/agents/:id/undrain", ["POST"]],
  ["/v1/leases", ["GET", "POST", "DELETE"]],
  ["/v1/leases/:id", ["GET", "DELETE"]],
  ["/v1/leases/:id/renew", ["POST"]],
  ["/v1/leases/:id/handover", ["POST"]],
  ["/v1/leases/:id/screenshot", ["GET"]],
  ["/v1/leases/:id/logs", ["GET"]],
  ["/v1/leases/:id/stream", ["GET"]],
  ["/v1/leases/:id/stream.mjpeg", ["GET"]],
  ["/v1/leases/:id/input", ["GET"]],
  ["/v1/audit", ["GET"]],
  ["/v1/stats/usage", ["GET"]],
  ["/agent/connect", ["GET"]],
  ["/agent/stream/:id", ["GET"]],
];

const matches = (pattern: string, path: string): boolean => {
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return false;
  return want.every((segment, index) => {
    const actual = got[index] ?? "";
    return segment.startsWith(":") ? actual !== "" : segment === actual;
  });
};

/** The `Allow` value for `path`, or `undefined` when no method route serves it. */
export const allowFor = (url: string): string | undefined => {
  const queryAt = url.search(/[?#]/);
  const path = queryAt < 0 ? url : url.slice(0, queryAt);
  const route = ROUTES.find(([pattern]) => matches(pattern, path));
  if (route === undefined) return undefined;
  return route[1].flatMap((method) => (method === "GET" ? ["GET", "HEAD"] : [method])).join(",");
};

/**
 * The router fails unmatched requests with `RouteNotFound`; answer them as the Rust hub's
 * fallback does: 405 with `Allow` when the path exists for another method, else 404.
 */
export const middleware = <E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  E,
  R | HttpServerRequest.HttpServerRequest
> =>
  Effect.catchIf(
    app,
    (error: E) =>
      error instanceof HttpServerError.HttpServerError && error.reason._tag === "RouteNotFound",
    () =>
      Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
        const allow = allowFor(request.url);
        return allow === undefined
          ? notFoundResponse()
          : jsonError(405, { error: reasonPhrase(405), code: "METHOD_NOT_ALLOWED" }, { allow });
      }),
  );
