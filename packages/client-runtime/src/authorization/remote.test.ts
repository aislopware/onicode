import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  CLIENT_VERSION_HEADER,
  EnvironmentAuthInvalidError,
  EnvironmentId,
  ProfileId,
  ProfileMemberId,
} from "@onicode/contracts";
import {
  bootstrapRemoteBearerSession,
  exchangeProfileSessionVoucher,
  issueRemoteWebSocketTicket,
  resolveRemoteWebSocketConnectionUrl,
} from "./remote.ts";
import {
  RemoteEnvironmentAuthorization,
  layer as layerRemoteEnvironmentAuthorization,
} from "./service.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { ClientAppVersion } from "../platform/capabilities.ts";
import * as RpcHttp from "../rpc/http.ts";

const isEnvironmentAuthInvalidError = Schema.is(EnvironmentAuthInvalidError);

type FetchCall = readonly [input: RequestInfo | URL, init: RequestInit];

const recordedFetch = (...responses: ReadonlyArray<Response>) => {
  const calls: Array<FetchCall> = [];
  let responseIndex = 0;
  const fetchFn = ((input, init) => {
    calls.push([input, init ?? {}]);
    const response = responses[responseIndex++];
    if (!response) {
      return Promise.reject(new Error("Unexpected fetch call"));
    }
    return Promise.resolve(response);
  }) satisfies typeof fetch;

  return { fetchFn, calls };
};

const provideRemoteHttp = (fetchFn: typeof fetch) =>
  Effect.provide(RpcHttp.layerRemoteHttpClient(fetchFn));

const expectFetchCall = (
  calls: ReadonlyArray<FetchCall>,
  index: number,
  expected: {
    readonly url: string;
    readonly method: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): void => {
  const call = calls[index - 1];
  expect(call).toBeDefined();
  if (!call) {
    return;
  }

  const [url, init] = call;
  expect(String(url)).toBe(expected.url);
  expect(init).toEqual(
    expect.objectContaining({
      method: expected.method,
    }),
  );
  expect(init.headers).toEqual(expect.objectContaining(expected.headers ?? {}));

  if ("body" in expected) {
    const body = init.body;
    if (typeof body === "string") {
      expect(body).toBe(expected.body);
    } else if (body instanceof Uint8Array) {
      expect(new TextDecoder().decode(body)).toBe(expected.body);
    } else {
      throw new Error("Expected fetch request body");
    }
  }
};

describe("remote environment authorization", () => {
  it.effect("allows a client to explicitly narrow a pairing grant", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(
        Response.json(
          {
            access_token: "read-only-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "orchestration:read",
          },
          { status: 200 },
        ),
      );

      yield* bootstrapRemoteBearerSession({
        httpBaseUrl: "https://remote.example.com/",
        credential: "pairing-token",
        scopes: ["orchestration:read"],
      }).pipe(provideRemoteHttp(fetch.fetchFn));

      expectFetchCall(fetch.calls, 1, {
        url: "https://remote.example.com/oauth/token",
        method: "POST",
        body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token=pairing-token&subject_token_type=urn%3Aonicode%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token&scope=orchestration%3Aread&client_version=0.0.0",
      });
    }),
  );

  it.effect("revives declared typed errors from remote auth failures", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(
        Response.json(
          {
            _tag: "EnvironmentAuthInvalidError",
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-auth-test",
          },
          { status: 401 },
        ),
      );

      const error = yield* issueRemoteWebSocketTicket({
        httpBaseUrl: "https://remote.example.com/",
        bearerToken: "expired-token",
        use: "rpc",
      }).pipe(provideRemoteHttp(fetch.fetchFn), Effect.flip);

      expect(isEnvironmentAuthInvalidError(error)).toBe(true);
      if (isEnvironmentAuthInvalidError(error)) {
        expect(error.reason).toBe("missing_credential");
        expect(error.traceId).toBe("trace-auth-test");
      }
    }),
  );

  it.effect("mints an audience-scoped WebSocket ticket", () =>
    Effect.gen(function* () {
      const fetch = recordedFetch(
        Response.json({ ticket: "rpc-ticket", expiresAt: "2026-05-01T12:05:00.000Z" }),
      );

      const url = yield* resolveRemoteWebSocketConnectionUrl({
        wsBaseUrl: "wss://remote.example.com/",
        httpBaseUrl: "https://remote.example.com/",
        bearerToken: "bearer-token",
      }).pipe(provideRemoteHttp(fetch.fetchFn));

      expect(fetch.calls.map(([target]) => String(target))).toEqual([
        "https://remote.example.com/api/auth/websocket-ticket/rpc",
      ]);
      expectFetchCall(fetch.calls, 1, {
        url: "https://remote.example.com/api/auth/websocket-ticket/rpc",
        method: "POST",
        headers: { authorization: "Bearer bearer-token" },
      });
      expect(new URL(url).searchParams.get("wsTicket")).toBe("rpc-ticket");
    }),
  );

  it.effect("hedges a hung descriptor request and keeps waiting for a success", () =>
    Effect.gen(function* () {
      const attempts: Array<{
        readonly resolve: (response: Response) => void;
        readonly reject: (error: unknown) => void;
      }> = [];
      const fetchFn = (() =>
        new Promise<Response>((resolve, reject) => {
          attempts.push({ resolve, reject });
        })) satisfies typeof fetch;
      const fiber = yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: "http://remote.example.com/",
      }).pipe(provideRemoteHttp(fetchFn), Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust(Duration.millis(1_999));
      expect(attempts).toHaveLength(1);
      yield* TestClock.adjust(Duration.millis(1));
      expect(attempts).toHaveLength(2);

      // A failure after the hedge starts must not cancel the attempt that is about to succeed.
      attempts[0]?.reject(new TypeError("Network request failed"));
      attempts[1]?.resolve(
        Response.json({
          environmentId: "environment-remote",
          label: "Remote environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      );
      expect(yield* Fiber.join(fiber)).toMatchObject({ environmentId: "environment-remote" });
    }),
  );

  it.effect("enforces HTTPS and redirect:'error' on session voucher exchange", () =>
    Effect.gen(function* () {
      const samplePayload = {
        voucher: {
          v: 1 as const,
          profileId: ProfileId.make("prof-1"),
          voucherMemberId: ProfileMemberId.make("mem-1"),
          targetMemberId: ProfileMemberId.make("mem-2"),
          targetEnvironmentId: EnvironmentId.make("env-target"),
          nonce: "nonce-1234567890",
          clientLabel: "iPhone",
          scopes: ["orchestration:read" as const],
          issuedAtMs: 1_760_000_000_000,
          expiresAtMs: 1_760_000_300_000,
        },
        signatureB64: "sig-b64",
      };

      const plaintextFetch = recordedFetch();
      const rejected = yield* exchangeProfileSessionVoucher({
        httpBaseUrl: "http://192.168.1.20:3773",
        payload: samplePayload,
      }).pipe(provideRemoteHttp(plaintextFetch.fetchFn), Effect.flip);
      expect(rejected._tag).toBe("RemoteEnvironmentAuthVoucherRejectedError");
      expect(plaintextFetch.calls).toHaveLength(0);

      const httpsFetch = recordedFetch(
        Response.json({
          access_token: "bearer-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          scope: "orchestration:read",
          expires_in: 3600,
        }),
      );
      yield* exchangeProfileSessionVoucher({
        httpBaseUrl: "https://remote.ts.net/",
        payload: samplePayload,
      }).pipe(provideRemoteHttp(httpsFetch.fetchFn));
      expect(httpsFetch.calls).toHaveLength(1);
      expect(httpsFetch.calls[0]?.[1].redirect).toBe("error");
    }),
  );

  it.effect(
    "omits x-oni-client-version on descriptor discovery and legacy pre-version-sync update tickets",
    () => {
      const sampleVoucher = {
        voucher: {
          v: 1 as const,
          profileId: ProfileId.make("prof-1"),
          voucherMemberId: ProfileMemberId.make("mem-1"),
          targetMemberId: ProfileMemberId.make("mem-2"),
          targetEnvironmentId: EnvironmentId.make("env-legacy"),
          nonce: "nonce-1234567890",
          clientLabel: "Desktop",
          scopes: ["orchestration:read" as const],
          issuedAtMs: 1_760_000_000_000,
          expiresAtMs: 1_760_000_300_000,
        },
        signatureB64: "sig-b64",
      };
      const tokenOk = () =>
        Response.json({
          access_token: "token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "orchestration:read",
        });
      const fetch = recordedFetch(
        Response.json({
          environmentId: "env-legacy",
          label: "Legacy Mac",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.40.0",
          capabilities: { repositoryIdentity: true },
        }),
        Response.json({ ticket: "legacy-rpc-ticket", expiresAt: "2026-05-01T12:05:00.000Z" }),
        Response.json({
          environmentId: "env-current",
          label: "Current Mac",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.40.5",
          minClientVersion: "0.40.5",
          capabilities: { repositoryIdentity: true },
        }),
        Response.json({ ticket: "update-ticket", expiresAt: "2026-05-01T12:05:00.000Z" }),
        tokenOk(),
        tokenOk(),
        tokenOk(),
        tokenOk(),
      );
      return Effect.gen(function* () {
        const auth = yield* RemoteEnvironmentAuthorization;
        const legacy = yield* auth.authorizeBearer({
          expectedEnvironmentId: EnvironmentId.make("env-legacy"),
          httpBaseUrl: "https://legacy.example.com/",
          wsBaseUrl: "wss://legacy.example.com/",
          bearerToken: "legacy-bearer",
          ticketUse: "update",
        });
        expect(legacy.updateOnly).toBe(false);

        const current = yield* auth.authorizeBearer({
          expectedEnvironmentId: EnvironmentId.make("env-current"),
          httpBaseUrl: "https://current.example.com/",
          wsBaseUrl: "wss://current.example.com/",
          bearerToken: "current-bearer",
          ticketUse: "update",
        });
        expect(current.updateOnly).toBe(true);

        yield* bootstrapRemoteBearerSession({
          httpBaseUrl: "https://legacy.example.com/",
          credential: "pairing-code",
          omitClientVersionHeader: true,
        });
        yield* bootstrapRemoteBearerSession({
          httpBaseUrl: "https://current.example.com/",
          credential: "pairing-code",
        });
        yield* exchangeProfileSessionVoucher({
          httpBaseUrl: "https://legacy.example.com/",
          payload: sampleVoucher,
          omitClientVersionHeader: true,
        });
        yield* exchangeProfileSessionVoucher({
          httpBaseUrl: "https://current.example.com/",
          payload: sampleVoucher,
        });

        const headerValue = (index: number) =>
          new Headers(fetch.calls[index]?.[1].headers).get(CLIENT_VERSION_HEADER);

        expect(String(fetch.calls[0]?.[0])).toBe(
          "https://legacy.example.com/.well-known/onicode/environment",
        );
        expect(headerValue(0)).toBeNull();
        expect(String(fetch.calls[1]?.[0])).toBe(
          "https://legacy.example.com/api/auth/websocket-ticket/rpc",
        );
        expect(headerValue(1)).toBeNull();

        expect(String(fetch.calls[2]?.[0])).toBe(
          "https://current.example.com/.well-known/onicode/environment",
        );
        expect(headerValue(2)).toBeNull();
        expect(String(fetch.calls[3]?.[0])).toBe(
          "https://current.example.com/api/auth/websocket-ticket/update",
        );
        expect(headerValue(3)).toBe("0.41.0");

        expect(String(fetch.calls[4]?.[0])).toBe("https://legacy.example.com/oauth/token");
        expect(headerValue(4)).toBeNull();
        expectFetchCall(fetch.calls, 5, {
          url: "https://legacy.example.com/oauth/token",
          method: "POST",
          body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token=pairing-code&subject_token_type=urn%3Aonicode%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token&client_version=0.41.0",
        });

        expect(String(fetch.calls[5]?.[0])).toBe("https://current.example.com/oauth/token");
        expect(headerValue(5)).toBe("0.41.0");

        expect(String(fetch.calls[6]?.[0])).toBe(
          "https://legacy.example.com/api/profile-sync/vouch-exchange",
        );
        expect(headerValue(6)).toBeNull();
        expect(String(fetch.calls[7]?.[0])).toBe(
          "https://current.example.com/api/profile-sync/vouch-exchange",
        );
        expect(headerValue(7)).toBe("0.41.0");
      }).pipe(
        Effect.provide(layerRemoteEnvironmentAuthorization),
        provideRemoteHttp(fetch.fetchFn),
        Effect.provideService(ClientAppVersion, "0.41.0"),
      );
    },
  );
});
