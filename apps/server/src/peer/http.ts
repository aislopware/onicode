import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
  managedCapabilityDenial,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PushNotifications from "../push/PushNotifications.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerVersionPolicy from "../versionPolicy.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * A link session is accepted on `/mcp` and here, nowhere else. This is a route and not an MCP
 * tool so that no agent's tool list can hold it: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const push = yield* PushNotifications.PushNotifications;
    const settings = yield* ServerSettings.ServerSettingsService;
    const versionPolicy = yield* ServerVersionPolicy.resolveVersionPolicy;
    /** A linked environment's own session, as `/mcp` admits one. */
    const linkCaller = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
      if (request.headers.origin !== undefined) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "This route does not accept browser requests.",
        });
      }
      yield* versionPolicy.checkClientRequest({ request, surface: "peer_in", mode: "normal" });
      return yield* auth.authenticateMcpClient(request).pipe(
        Effect.mapError((error) =>
          EnvironmentAuth.isServerAuthCredentialError(error)
            ? new EnvironmentHttpUnauthorizedError({
                message: "Only a linked environment's session is accepted here.",
              })
            : new EnvironmentHttpInternalServerError({
                message: "The session could not be checked.",
              }),
        ),
      );
    });
    return handlers
      .handle(
        "pushActivity",
        Effect.fn("environment.peerLink.pushActivity")(function* (args) {
          const caller = yield* linkCaller;
          const disabled = managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments");
          if (!caller.peerLink || disabled !== undefined) {
            return yield* new EnvironmentHttpForbiddenError({
              message: disabled ?? "Only a linked environment's session is accepted here.",
            });
          }
          const covered = yield* push
            .acceptRelay({ sender: caller.sessionId, request: args.payload })
            .pipe(
              Effect.tapError((cause) => Effect.logWarning("peer.push_relay_failed", { cause })),
              Effect.mapError(
                () =>
                  new EnvironmentHttpInternalServerError({
                    message: "The devices could not be read.",
                  }),
              ),
            );
          return { covered };
        }),
      )
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          yield* noStore;
          const caller = yield* linkCaller;
          return yield* issuer.issue(caller, args.payload).pipe(
            Effect.catchTags({
              PeerClientPairingRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      );
  }),
);
