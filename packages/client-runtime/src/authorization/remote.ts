import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  type AuthClientPresentationMetadata,
  AuthEnvironmentBootstrapTokenType,
  AuthTailnetIdentityTokenType,
  AuthTokenExchangeGrantType,
  type AuthEnvironmentScope,
  type AuthWebSocketTicketUse,
  CLIENT_VERSION_HEADER,
  EnvironmentHttpCommonError,
  type ProfileSyncVouchExchangeInput,
} from "@onicode/contracts";
import { encodeOAuthScope } from "@onicode/shared/oauthScope";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { ClientAppVersion } from "../platform/capabilities.ts";
import { isEncryptedVoucherOrigin } from "../state/profileSyncHealth.ts";
import {
  executeEnvironmentHttpRequest,
  hedgeIdempotentRequest,
  makeEnvironmentHttpApiGroupClient,
  RemoteEnvironmentAuthUndeclaredStatusError,
  RemoteEnvironmentAuthVoucherRejectedError,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";

export { RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";
export type RemoteEnvironmentAuthError = RemoteEnvironmentRequestError;

const decodeEnvironmentHttpCommonError = Schema.decodeUnknownOption(EnvironmentHttpCommonError);
const decodeUnknownJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;

const clientMetadataTokenExchangeFields = (
  clientMetadata: AuthClientPresentationMetadata | undefined,
) => {
  const displayOs = clientMetadata?.os;
  return {
    ...(clientMetadata?.label ? { client_label: clientMetadata.label } : {}),
    ...(clientMetadata?.deviceType ? { client_device_type: clientMetadata.deviceType } : {}),
    ...(displayOs && displayOs !== "unknown" && displayOs !== "other"
      ? { client_os: displayOs }
      : {}),
  };
};

export const bootstrapRemoteBearerSession = Effect.fn(
  "clientRuntime.authorization.bootstrapRemoteBearerSession",
)(function* (input: {
  readonly httpBaseUrl: string;
  /** A pairing code, or `{ tailnet: true }` to sign in by this device's tailnet identity. */
  readonly credential: string | { readonly tailnet: true };
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly clientMetadata?: AuthClientPresentationMetadata;
  readonly timeoutMs?: number;
  readonly omitClientVersionHeader?: boolean;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(
    input.httpBaseUrl,
    "auth",
    input.omitClientVersionHeader ? { omitClientVersionHeader: true } : undefined,
  );
  const clientVersion = yield* ClientAppVersion;
  const tailnet = typeof input.credential !== "string";
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/oauth/token"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    client.token({
      payload: {
        grant_type: AuthTokenExchangeGrantType,
        subject_token: typeof input.credential === "string" ? input.credential : "tailnet",
        subject_token_type: tailnet
          ? AuthTailnetIdentityTokenType
          : AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        ...(input.scopes ? { scope: encodeOAuthScope(input.scopes) } : {}),
        ...clientMetadataTokenExchangeFields(input.clientMetadata),
        client_version: clientVersion,
      },
    }),
  );
});

/** Exchanges a signed Profile Sync session voucher on a target member for a scoped bearer token. */
export const exchangeProfileSessionVoucher = Effect.fn(
  "clientRuntime.authorization.exchangeProfileSessionVoucher",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly payload: ProfileSyncVouchExchangeInput;
  readonly timeoutMs?: number;
  readonly omitClientVersionHeader?: boolean;
}) {
  if (!isEncryptedVoucherOrigin(input.httpBaseUrl)) {
    return yield* new RemoteEnvironmentAuthVoucherRejectedError({
      status: 400,
      message: "Session voucher exchange requires an encrypted HTTPS origin.",
    });
  }
  const httpClient = yield* HttpClient.HttpClient;
  const clientVersion = input.omitClientVersionHeader === true ? null : yield* ClientAppVersion;
  const requestUrl = environmentEndpointUrl(input.httpBaseUrl, "/api/profile-sync/vouch-exchange");
  const baseRequest = HttpClientRequest.post(requestUrl).pipe(
    HttpClientRequest.bodyJsonUnsafe(input.payload),
  );
  const request =
    clientVersion === null
      ? baseRequest
      : HttpClientRequest.setHeader(CLIENT_VERSION_HEADER, clientVersion)(baseRequest);
  return yield* executeEnvironmentHttpRequest(
    requestUrl,
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    httpClient.execute(request).pipe(
      // Signed vouchers and returned bearer tokens must never follow a redirect (e.g. 307 to http://).
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.flatMap((response) =>
        Effect.gen(function* () {
          if (response.status >= 200 && response.status < 300) {
            return yield* HttpClientResponse.schemaBodyJson(AuthAccessTokenResult)(response);
          }
          const rawText = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
          const parsedJson =
            rawText.length > 0
              ? Option.getOrElse(decodeUnknownJsonString(rawText), () => null)
              : null;
          const commonError = decodeEnvironmentHttpCommonError(parsedJson);
          if (Option.isSome(commonError)) {
            return yield* commonError.value;
          }
          const jsonDetail =
            parsedJson !== null &&
            typeof parsedJson === "object" &&
            typeof (parsedJson as { message?: unknown }).message === "string"
              ? (parsedJson as { message: string }).message.trim()
              : "";
          const trimmedText = rawText.trim();
          const textDetail =
            jsonDetail.length > 0
              ? jsonDetail
              : trimmedText.length > 0 && trimmedText.length <= 240 && !trimmedText.startsWith("<")
                ? trimmedText
                : undefined;
          if (
            response.status === 400 ||
            response.status === 401 ||
            response.status === 403 ||
            response.status === 404 ||
            response.status === 413 ||
            response.status === 429
          ) {
            return yield* new RemoteEnvironmentAuthVoucherRejectedError({
              status: response.status,
              message:
                textDetail ??
                (response.status === 403
                  ? "Automatic trust is not enabled for the vouching machine on this host."
                  : response.status === 404
                    ? "Voucher exchange endpoint not available on this host."
                    : response.status === 401
                      ? "Voucher authentication failed."
                      : "Invalid or rate-limited session voucher."),
            });
          }
          return yield* new RemoteEnvironmentAuthUndeclaredStatusError({
            requestUrl,
            status: response.status,
          });
        }),
      ),
    ),
  );
});

export const fetchRemoteSessionState = Effect.fn(
  "clientRuntime.authorization.fetchRemoteSessionState",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly bearerToken: string;
  readonly timeoutMs?: number;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "auth");
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/api/auth/session"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    client.session({
      headers: {
        authorization: `Bearer ${input.bearerToken}`,
      },
    }),
  );
});

const webSocketTicketPath = (use: AuthWebSocketTicketUse) => `/api/auth/websocket-ticket/${use}`;

export const issueRemoteWebSocketTicket = Effect.fn(
  "clientRuntime.authorization.issueRemoteWebSocketTicket",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly bearerToken: string;
  readonly use: AuthWebSocketTicketUse;
  readonly timeoutMs?: number;
  readonly omitClientVersionHeader?: boolean;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(
    input.httpBaseUrl,
    "auth",
    input.omitClientVersionHeader ? { omitClientVersionHeader: true } : undefined,
  );
  const headers = { authorization: `Bearer ${input.bearerToken}` };
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, webSocketTicketPath(input.use)),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    // Bearer tickets are stateless and short-lived, so an unused duplicate is harmless.
    hedgeIdempotentRequest(client.webSocketTicketFor({ headers, params: { use: input.use } })),
  );
});

function rpcSocketUrl(wsBaseUrl: string): URL {
  const url = new URL(wsBaseUrl);
  if (url.pathname === "" || url.pathname === "/") {
    url.pathname = "/ws";
  }
  return url;
}

export const resolveRemoteWebSocketConnectionUrl = Effect.fn(
  "clientRuntime.authorization.resolveRemoteWebSocketConnectionUrl",
)(function* (input: {
  readonly wsBaseUrl: string;
  readonly httpBaseUrl: string;
  readonly bearerToken: string;
  readonly use?: "rpc" | "update";
  readonly timeoutMs?: number;
  readonly omitClientVersionHeader?: boolean;
}) {
  const issued = yield* issueRemoteWebSocketTicket({
    httpBaseUrl: input.httpBaseUrl,
    bearerToken: input.bearerToken,
    use: input.use ?? "rpc",
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.omitClientVersionHeader ? { omitClientVersionHeader: true } : {}),
  });

  const url = rpcSocketUrl(input.wsBaseUrl);
  url.searchParams.set("wsTicket", Redacted.value(issued.ticket));
  return url.toString();
});
