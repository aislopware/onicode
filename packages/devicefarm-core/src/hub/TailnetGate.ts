import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";

import { jsonError } from "./ErrorEnvelope.ts";
import { isTailnetOrLocal } from "./ip.ts";
import { peerOf } from "./RequestPeer.ts";

/** May this peer talk to the hub at all (`tailnet_only`)? */
export const reachable = (tailnetOnly: boolean, ip: string): boolean =>
  !tailnetOnly || isTailnetOrLocal(ip);

export const TAILNET_ONLY_MESSAGE = "hub accepts connections from loopback and tailnet peers only";

export const forbiddenResponse = (): HttpServerResponse.HttpServerResponse =>
  jsonError(403, { error: TAILNET_ONLY_MESSAGE, code: "TAILNET_ONLY" });

/** Answers nobody outside loopback and the tailnet, before any other handling. */
export const middleware =
  (tailnetOnly: boolean) =>
  <E, R>(
    app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ): Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    R | HttpServerRequest.HttpServerRequest
  > =>
    tailnetOnly
      ? Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
          reachable(tailnetOnly, peerOf(request).ip) ? app : Effect.succeed(forbiddenResponse()),
        )
      : app;
