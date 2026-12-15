import {
  AuthAccessWriteScope,
  AuthEnvironmentBootstrapTokenType,
  AuthEnvironmentMaintainScope,
  pairingCredentialScopes,
  AuthGrantScope,
  AuthTailnetIdentityTokenType,
  EnvironmentAuthInvalidError,
  type EnvironmentAuthCredentialFailureReason,
  type EnvironmentAuthInvalidReason,
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentInternalError,
  type EnvironmentInternalErrorReason,
  EnvironmentOperationForbiddenError,
  EnvironmentRequestInvalidError,
  type EnvironmentRequestInvalidReason,
  EnvironmentResourceNotFoundError,
  type EnvironmentResourceNotFoundReason,
  EnvironmentScopeRequiredError,
  type EnvironmentVersionIncompatibleError,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
} from "@onicode/contracts";
import type { AuthEnvironmentScope } from "@onicode/contracts";
import { parseOAuthScope } from "@onicode/shared/oauthScope";
import { causeErrorTag } from "@onicode/shared/observability";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as HttpEffect from "effect/http/HttpEffect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { deriveAuthClientMetadata, readRequestSocketPeer } from "./utils.ts";
import * as TailnetAccess from "../tailnet/TailnetAccess.ts";
import * as ServerVersionPolicy from "../versionPolicy.ts";
import { requestUrl } from "../requestUrl.ts";

const CREDENTIAL_RESPONSE_HEADERS = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const appendCredentialResponseHeaders = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeaders(response, CREDENTIAL_RESPONSE_HEADERS)),
);

const currentEnvironmentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

export const annotateEnvironmentRequest =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (endpoint: string) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    const traceId = yield* currentEnvironmentTraceId;

    // A client that drops the connection interrupts the request; that is not a failure.
    yield* Effect.addFinalizer((exit) =>
      exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)
        ? Effect.logWarning("environment api request failed", {
            endpoint,
            traceId,
            errorTag: causeErrorTag(exit.cause),
            cause: exit.cause,
          })
        : Effect.void,
    );
    yield* Effect.annotateLogsScoped({ "environment.endpoint": endpoint, traceId });
    yield* Effect.annotateCurrentSpan({
      "environment.endpoint": endpoint,
      "http.request.method": request.method,
      "url.path": url._tag === "Some" ? url.value.pathname : "unknown",
    });
  });

export function failEnvironmentAuthInvalid(
  reason: EnvironmentAuthInvalidReason,
  credentialFailureReason?: EnvironmentAuthCredentialFailureReason,
) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason,
          ...(credentialFailureReason === undefined ? {} : { credentialFailureReason }),
          traceId,
        }),
      ),
    ),
  );
}

export function failEnvironmentInvalidRequest(reason: EnvironmentRequestInvalidReason) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(new EnvironmentRequestInvalidError({ code: "invalid_request", reason, traceId })),
    ),
  );
}

export function failEnvironmentScopeRequired(requiredScope: AuthEnvironmentScope) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentScopeRequiredError({
          code: "insufficient_scope",
          requiredScope,
          traceId,
        }),
      ),
    ),
  );
}

function failEnvironmentOperationForbidden(reason: "current_session_revoke_not_allowed") {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(
        new EnvironmentOperationForbiddenError({
          code: "operation_forbidden",
          reason,
          traceId,
        }),
      ),
    ),
  );
}

export function failEnvironmentNotFound(reason: EnvironmentResourceNotFoundReason) {
  return currentEnvironmentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(new EnvironmentResourceNotFoundError({ code: "not_found", reason, traceId })),
    ),
  );
}

/**
 * Enforces `ServerVersionPolicy` while exempting Desktop's own `desktop-bootstrap` session ONLY
 * from a `minClientVersion` floor strictly above `serverVersion` (and still re-checking exact
 * `clientVersion === serverVersion` parity when exempting the floor).
 */
export const authenticateWithVersionPolicy = <E, R>(input: {
  readonly checkVersion: (
    ignoreMinClientFloor?: boolean,
  ) => Effect.Effect<void, EnvironmentVersionIncompatibleError>;
  readonly authenticate: () => Effect.Effect<EnvironmentAuth.AuthenticatedSession, E, R>;
}): Effect.Effect<
  EnvironmentAuth.AuthenticatedSession,
  EnvironmentVersionIncompatibleError | E,
  R
> =>
  input.checkVersion(false).pipe(
    Effect.as<EnvironmentAuth.AuthenticatedSession | null>(null),
    Effect.catchTags({
      EnvironmentVersionIncompatibleError: (error) =>
        error.reason === "client_below_min_version" && error.outdatedSide === "both"
          ? input.authenticate().pipe(
              Effect.mapError(() => error),
              Effect.flatMap((authenticated) =>
                authenticated.subject === "desktop-bootstrap"
                  ? input.checkVersion(true).pipe(Effect.as(authenticated))
                  : Effect.fail(error),
              ),
            )
          : Effect.fail(error),
    }),
    Effect.filterOrElse(
      (preAuthenticated): preAuthenticated is EnvironmentAuth.AuthenticatedSession =>
        preAuthenticated !== null,
      () => input.authenticate(),
    ),
  );

/**
 * `<img>` and WebSocket cannot set headers, so media routes (device hub, preview stream)
 * authenticate the way the `/ws` upgrade does: a short-lived `wsTicket` minted over
 * authenticated HTTP.
 */
export const authenticateMediaRequest =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (requiredScope: AuthEnvironmentScope) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const versionPolicy = yield* ServerVersionPolicy.resolveVersionPolicy;
    const url = requestUrl(request);
    // Treat ANY `wsTicket` query param (even blank/duplicate) as ticket mode; EnvironmentAuth
    // strictly rejects blank/duplicate tickets without falling back to Bearer auth.
    const hasWsTicket = url._tag === "Some" && url.value.searchParams.getAll("wsTicket").length > 0;
    const authenticate = () =>
      serverAuth.authenticateWebSocketUpgrade(request, "media").pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (EnvironmentAuth.isServerAuthCredentialError(error)) {
              return yield* failEnvironmentAuthInvalid(
                EnvironmentAuth.serverAuthCredentialReason(error),
                EnvironmentAuth.serverAuthCredentialFailureReason(error),
              );
            }
            return yield* failEnvironmentInternal("internal_error", error);
          }),
        ),
      );
    const session = hasWsTicket
      ? yield* authenticate()
      : yield* authenticateWithVersionPolicy({
          checkVersion: (ignoreMinClientFloor) =>
            versionPolicy.checkClientRequest({
              request,
              surface: "http",
              mode: "normal",
              ...(ignoreMinClientFloor ? { ignoreMinClientFloor: true } : {}),
            }),
          authenticate,
        });
    if (!session.scopes.includes(requiredScope)) {
      return yield* failEnvironmentScopeRequired(requiredScope);
    }
    return session;
  });

export const failEnvironmentInternal =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (
    reason: EnvironmentInternalErrorReason,
    error?: unknown,
    detail?: string,
  ) {
    const traceId = yield* currentEnvironmentTraceId;
    if (error !== undefined) {
      yield* Effect.logError("environment api operation failed", {
        reason,
        traceId,
        cause: error,
      });
    }
    return yield* new EnvironmentInternalError({
      code: "internal_error",
      reason,
      traceId,
      ...(detail === undefined ? {} : { detail }),
    });
  });

export const requireEnvironmentScope = Effect.fn("environment.auth.requireScope")(function* (
  scope: AuthEnvironmentScope,
) {
  const session = yield* EnvironmentAuthenticatedPrincipal;
  if (!session.scopes.has(scope)) {
    return yield* failEnvironmentScopeRequired(scope);
  }
  return session;
});

export const layerAuthenticatedAuth = Layer.effect(
  EnvironmentAuthenticatedAuth,
  Effect.gen(function* () {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const versionPolicy = yield* ServerVersionPolicy.resolveVersionPolicy;
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = requestUrl(request);
        const isUpdateTicketRoute =
          url._tag === "Some" &&
          url.value.pathname.replace(/\/+$/, "").endsWith("/api/auth/websocket-ticket/update");
        const authenticate = () =>
          serverAuth.authenticateHttpRequest(request).pipe(
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
              failEnvironmentAuthInvalid(
                EnvironmentAuth.serverAuthCredentialReason(error),
                EnvironmentAuth.serverAuthCredentialFailureReason(error),
              ),
            ),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
              failEnvironmentInternal("internal_error", error),
            ),
          );
        const session = yield* authenticateWithVersionPolicy({
          checkVersion: (ignoreMinClientFloor) =>
            versionPolicy.checkClientRequest({
              request,
              surface: "http",
              mode: isUpdateTicketRoute ? "update-only" : "normal",
              ...(ignoreMinClientFloor ? { ignoreMinClientFloor: true } : {}),
            }),
          authenticate,
        });
        return yield* httpEffect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            ...session,
            scopes: new Set(session.scopes),
          }),
        );
      });
  }),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "auth",
  Effect.fnUntraced(function* (handlers) {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const tailnet = yield* TailnetAccess.TailnetAccess;
    const versionPolicy = yield* ServerVersionPolicy.resolveVersionPolicy;

    return handlers
      .handle(
        "session",
        Effect.fn("environment.auth.session")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.identifier);
            const request = yield* HttpServerRequest.HttpServerRequest;
            yield* versionPolicy
              .checkClientRequest({
                request,
                surface: "session",
                mode: "update-only",
              })
              .pipe(
                Effect.catchTags({
                  EnvironmentVersionIncompatibleError: (error) =>
                    error.reason === "client_below_min_version" && error.outdatedSide === "both"
                      ? serverAuth.authenticateHttpRequest(request).pipe(
                          Effect.mapError(() => error),
                          Effect.flatMap((authenticated) =>
                            authenticated.subject === "desktop-bootstrap"
                              ? versionPolicy.checkClientRequest({
                                  request,
                                  surface: "session",
                                  mode: "update-only",
                                  ignoreMinClientFloor: true,
                                })
                              : Effect.fail(error),
                          ),
                        )
                      : Effect.fail(error),
                }),
              );
            return yield* serverAuth.getSessionState(request);
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("internal_error", error),
          ),
        ),
      )
      .handle(
        "token",
        Effect.fn("environment.auth.token")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.identifier);
            const request = yield* HttpServerRequest.HttpServerRequest;
            const isDesktopBootstrap =
              args.payload.subject_token_type === AuthEnvironmentBootstrapTokenType &&
              (yield* serverAuth.isDesktopBootstrapCredential(args.payload.subject_token));
            yield* versionPolicy.checkClientRequest({
              request,
              surface: "pairing",
              mode: versionPolicy.serverCanSelfUpdate ? "update-only" : "normal",
              explicitClientVersion: args.payload.client_version,
              ignoreMinClientFloor: isDesktopBootstrap,
            });
            const requestedScopes =
              args.payload.scope === undefined
                ? undefined
                : (parseOAuthScope(args.payload.scope)?.filter(Schema.is(AuthGrantScope)) ?? null);
            if (requestedScopes === null || requestedScopes?.length === 0) {
              return yield* failEnvironmentInvalidRequest("invalid_scope");
            }
            yield* appendCredentialResponseHeaders;
            const client = deriveAuthClientMetadata({
              request,
              presented: {
                ...(args.payload.client_label ? { label: args.payload.client_label } : {}),
                ...(args.payload.client_device_type
                  ? { deviceType: args.payload.client_device_type }
                  : {}),
                ...(args.payload.client_os ? { os: args.payload.client_os } : {}),
              },
            });
            if (args.payload.subject_token_type === AuthTailnetIdentityTokenType) {
              return yield* tailnet
                .signIn({ peer: readRequestSocketPeer(request.source), client })
                .pipe(
                  Effect.catchTags({
                    TailnetSignInRefusedError: (refusal) =>
                      Effect.logInfo("tailnet sign-in refused", { reason: refusal.reason }).pipe(
                        Effect.andThen(failEnvironmentAuthInvalid("tailnet_identity_refused")),
                      ),
                  }),
                );
            }
            return yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
              args.payload.subject_token,
              requestedScopes,
              client,
            );
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
            failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthCredentialFailureReason(error),
            ),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthInvalidRequestError, (error) =>
            failEnvironmentInvalidRequest(EnvironmentAuth.serverAuthInvalidRequestReason(error)),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("access_token_issuance_failed", error),
          ),
        ),
      )
      .handle(
        "webSocketTicketFor",
        Effect.fn("environment.auth.webSocketTicketFor")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.identifier);
            const session =
              args.params.use === "update"
                ? yield* requireEnvironmentScope(AuthEnvironmentMaintainScope)
                : yield* EnvironmentAuthenticatedPrincipal;
            yield* appendCredentialResponseHeaders;
            return yield* serverAuth.issueWebSocketTicket(session, { use: args.params.use });
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("websocket_ticket_issuance_failed", error),
          ),
        ),
      )
      .handle(
        "pairingCredential",
        Effect.fn("environment.auth.pairingCredential")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.identifier);
            const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
            const delegatedScopes = pairingCredentialScopes(args.payload);
            if (
              delegatedScopes.length === 0 ||
              new Set<AuthEnvironmentScope>(delegatedScopes).size !== delegatedScopes.length
            ) {
              return yield* failEnvironmentInvalidRequest("invalid_scope");
            }
            for (const delegatedScope of delegatedScopes) {
              if (!session.scopes.has(delegatedScope)) {
                return yield* failEnvironmentScopeRequired(delegatedScope);
              }
            }
            return yield* serverAuth.issuePairingCredential(args.payload);
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("pairing_credential_issuance_failed", error),
          ),
          Effect.catchTags({
            ManagedPolicyRefusedError: (error) =>
              Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
          }),
        ),
      )
      .handle(
        "revokePairingLink",
        Effect.fn("environment.auth.revokePairingLink")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.identifier);
            yield* requireEnvironmentScope(AuthAccessWriteScope);
            const revoked = yield* serverAuth.revokePairingLink(args.payload.id);
            return { revoked };
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("pairing_link_revoke_failed", error),
          ),
        ),
      )
      .handle(
        "revokeClient",
        Effect.fn("environment.auth.revokeClient")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.identifier);
            const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
            const revoked = yield* serverAuth.revokeClientSession(
              session.sessionId,
              args.payload.sessionId,
            );
            return { revoked };
          },
          Effect.catchTags({
            ServerAuthForbiddenOperationError: () =>
              failEnvironmentOperationForbidden("current_session_revoke_not_allowed"),
          }),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("client_session_revoke_failed", error),
          ),
        ),
      )
      .handle(
        "revokeOtherClients",
        Effect.fn("environment.auth.revokeOtherClients")(
          function* (args) {
            yield* annotateEnvironmentRequest(args.endpoint.identifier);
            const session = yield* requireEnvironmentScope(AuthAccessWriteScope);
            const revokedCount = yield* serverAuth.revokeOtherClientSessions(session.sessionId);
            return { revokedCount };
          },
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("client_session_revoke_failed", error),
          ),
        ),
      );
  }),
);
