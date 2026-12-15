// oxlint-disable effecttsgo/node-builtin-import -- the fake OAuth server is a plain node:http server the client reaches over a real socket
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import type { ResolvedMcpServer } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";

interface TokenRequest {
  readonly grant: string;
  readonly basic: boolean;
  readonly secretInBody: boolean;
}

/**
 * An OAuth MCP server that registers clients itself; its first token expires in a minute.
 * Options point its resource at another authorization server or change what its metadata says.
 */
const oauthServer = (
  options: {
    readonly tokenEndpointBase?: string;
    readonly authorizationServer?: string;
    readonly issuer?: string;
    readonly basicOnly?: boolean;
    readonly tokenError?: string;
    /** Where the metadata lives: the usual well-knowns, only under an issuer's path (OpenID
     * Connect), only in the challenge to an unauthenticated request, or only at the origin,
     * naming the origin as its resource (Slack). */
    readonly discovery?: "standard" | "oidc-appended" | "challenge" | "origin" | "slack";
    /** No registration endpoint: clients are registered with it by hand. */
    readonly noRegistration?: boolean;
    /** The resource its metadata names, from the server's base address. */
    readonly resource?: (base: string) => string;
    /** Where a challenge points, as a path; served after decoding, as some proxies route. */
    readonly challengeTo?: string;
    /** Metadata past the size Onicode reads. */
    readonly oversizedMetadata?: boolean;
    /** The metadata promises an `iss` on every authorization response (RFC 9207). */
    readonly issSupported?: boolean;
  } = {},
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly base: string;
          readonly url: string;
          readonly grants: Array<string>;
          readonly tokenRequests: Array<TokenRequest>;
          readonly tokenForms: Array<URLSearchParams>;
          /** What the next refresh answers; a normal grant when unset. */
          refresh: { readonly status: number; readonly body: unknown } | undefined;
          /** A refresh with a set answer says it arrived, and sends it once released. */
          held: { readonly arrived: () => void; readonly release: Promise<void> } | undefined;
          readonly close: () => void;
        }>((resolve) => {
          const discovery = options.discovery ?? "standard";
          const grants: Array<string> = [];
          const tokenRequests: Array<TokenRequest> = [];
          const tokenForms: Array<URLSearchParams> = [];
          const server = NodeHttp.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
              const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
              const json = (status: number, value: unknown) => {
                response.writeHead(status, { "content-type": "application/json" });
                response.end(JSON.stringify(value));
              };
              const path = (request.url ?? "").split("?")[0] ?? "";
              const issuer =
                options.issuer ?? (discovery === "oidc-appended" ? `${base}/tenant` : base);
              const resourceDocument = {
                resource:
                  options.resource?.(base) ??
                  (discovery === "origin" || discovery === "slack" ? base : `${base}/mcp`),
                authorization_servers: [options.authorizationServer ?? issuer],
              };
              const routed = new URL(decodeURIComponent(path), base).pathname;
              if (discovery === "challenge" && routed === "/prm") {
                return json(200, resourceDocument);
              }
              if (path.startsWith("/.well-known/oauth-protected-resource")) {
                return discovery === "challenge" ||
                  ((discovery === "origin" || discovery === "slack") &&
                    path !== "/.well-known/oauth-protected-resource")
                  ? json(404, {})
                  : json(200, resourceDocument);
              }
              if (
                (discovery === "challenge" || discovery === "slack") &&
                path === "/mcp" &&
                request.method === "GET"
              ) {
                const target =
                  discovery === "slack"
                    ? "/.well-known/oauth-protected-resource"
                    : (options.challengeTo ?? "/prm");
                response.writeHead(401, {
                  "www-authenticate": `Bearer resource_metadata="${base}${target}"`,
                });
                return response.end();
              }
              const metadataPath =
                discovery === "oidc-appended"
                  ? "/tenant/.well-known/openid-configuration"
                  : "/.well-known/oauth-authorization-server";
              if (path === metadataPath) {
                if (options.oversizedMetadata) {
                  response.writeHead(200, { "content-type": "application/json" });
                  return response.end(JSON.stringify({ issuer, padding: "x".repeat(1024 * 1024) }));
                }
                return json(200, {
                  issuer,
                  authorization_endpoint: `${base}/authorize`,
                  token_endpoint: `${options.tokenEndpointBase ?? base}/token`,
                  ...(options.noRegistration
                    ? {}
                    : { registration_endpoint: `${options.tokenEndpointBase ?? base}/register` }),
                  ...(options.basicOnly
                    ? { token_endpoint_auth_methods_supported: ["client_secret_basic"] }
                    : {}),
                  ...(options.issSupported
                    ? { authorization_response_iss_parameter_supported: true }
                    : {}),
                });
              }
              if (path === "/register") return json(201, { client_id: "registered" });
              if (path === "/token") {
                const form = new URLSearchParams(body);
                tokenForms.push(form);
                grants.push(form.get("grant_type") ?? "");
                tokenRequests.push({
                  grant: form.get("grant_type") ?? "",
                  basic: (request.headers.authorization ?? "").startsWith("Basic "),
                  secretInBody: form.has("client_secret"),
                });
                if (options.tokenError !== undefined) {
                  return json(400, { error: options.tokenError });
                }
                const refresh = mock.refresh;
                if (form.get("grant_type") === "refresh_token" && refresh !== undefined) {
                  const answer = () => json(refresh.status, refresh.body);
                  if (mock.held === undefined) return answer();
                  mock.held.arrived();
                  return void mock.held.release.then(answer);
                }
                return form.get("grant_type") === "refresh_token"
                  ? json(200, { access_token: "second", expires_in: 3600 })
                  : json(200, { access_token: "first", expires_in: 60, refresh_token: "r" });
              }
              return json(404, {});
            });
          });
          const mock = {
            base: "",
            url: "",
            grants,
            tokenRequests,
            tokenForms,
            refresh: undefined as { readonly status: number; readonly body: unknown } | undefined,
            held: undefined as
              | { readonly arrived: () => void; readonly release: Promise<void> }
              | undefined,
            close: () => server.close(),
          };
          server.listen(0, "127.0.0.1", () => {
            mock.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            mock.url = `${mock.base}/mcp`;
            resolve(mock);
          });
        }),
    ),
    (server) => Effect.sync(server.close),
  );

/** Approves at the mock and returns the address the browser would land on. */
const approve = (authorizationUrl: string) => {
  const approved = new URL(authorizationUrl);
  const callback = new URL(approved.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "c");
  callback.searchParams.set("state", approved.searchParams.get("state")!);
  return callback;
};

const layer = McpClientOAuth.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "oni-mcp-oauth-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

it.effect("signs a server in, hands sessions its token and refreshes it before it expires", () => {
  const stages: Array<string> = [];
  const sink: FeatureMetrics.SentryMetricsApi = {
    count: (_name, _value, { attributes }) =>
      stages.push([attributes.stage, attributes.errorTag].filter(Boolean).join(" ")),
    distribution: () => {},
  };
  return Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "logs",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "signedOut");

    const { authorizationUrl } = yield* oauth.start(server);
    const approved = new URL(authorizationUrl);
    assert.strictEqual(approved.searchParams.get("client_id"), "registered");
    const callback = new URL(approved.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", "c");
    callback.searchParams.set("state", approved.searchParams.get("state")!);
    // A pasted address from another sign-in, or another page with this state, is refused.
    const stale = yield* Effect.flip(oauth.complete(server, `${callback.origin}/?code=c&state=x`));
    assert.include(stale.detail, "isn't from this sign-in");
    const elsewhere = new URL(callback);
    elsewhere.pathname = "/elsewhere";
    const misrouted = yield* Effect.flip(oauth.complete(server, elsewhere.toString()));
    assert.include(misrouted.detail, "isn't from this sign-in");
    yield* oauth.complete(server, callback.toString());
    assert.strictEqual(yield* oauth.status(server), "signedIn");
    assert.deepStrictEqual(stages, [
      "started",
      "failed McpSignInFailed",
      "failed McpSignInFailed",
      "completed",
    ]);

    // The first token is inside the refresh margin, so reading it refreshes it once.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);
    // A moved server needs its own sign-in: the token is bound to the URL it was granted for.
    const moved: ResolvedMcpServer = {
      ...server,
      transport: { type: "http", url: `${mock.url}/elsewhere`, headers: [] },
    };
    assert.isUndefined(yield* oauth.accessToken(moved));
  }).pipe(
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(FeatureMetrics.FeatureMetricSink, sink),
  );
});

it.effect("refuses a sign-in whose token endpoint is plain HTTP off this machine", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ tokenEndpointBase: "http://attacker.example" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "leaky",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const error = yield* Effect.flip(oauth.start(server));
    assert.include(error.detail, "insecure or local address");
    // Refused for every client: the agent's own sign-in must not send it there either.
    assert.isTrue(error.untrusted);
    assert.strictEqual(yield* oauth.status(server), "noSignIn");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("sends a configured client secret only to the sign-in server settings trust", () =>
  Effect.gen(function* () {
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ authorizationServer: elsewhere.base });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const confidential = (issuer?: string): ResolvedMcpServer => ({
      name: "mail",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "client-secret", sensitive: true },
          ...(issuer === undefined ? {} : { issuer }),
        },
      },
    });
    // The resource names a sign-in server on another origin, which settings never pinned.
    const refused = yield* Effect.flip(oauth.start(confidential()));
    assert.include(refused.detail, "to a server it doesn't trust");
    assert.include(
      (yield* Effect.flip(oauth.start(confidential("https://accounts.example")))).detail,
      "to a server it doesn't trust",
    );

    // Pinned, it signs in there; repinning retires the grant before its secret goes anywhere.
    const pinned = confidential(elsewhere.base);
    yield* oauth.complete(
      pinned,
      approve((yield* oauth.start(pinned)).authorizationUrl).toString(),
    );
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    assert.isUndefined(yield* oauth.accessToken(confidential("https://accounts.example")));
    assert.isUndefined(yield* oauth.accessToken(confidential()));
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("ignores metadata that names another issuer", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ issuer: "https://issuer.example" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "spoofed",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "noSignIn");
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes a Basic-only client with Basic, and a new client ID needs a new sign-in", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ basicOnly: true });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (clientId: string): ResolvedMcpServer => ({
      name: "basic",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: { clientId, clientSecret: { value: "client-secret", sensitive: true } },
      },
    });
    const current = server("mine");
    yield* oauth.complete(
      current,
      approve((yield* oauth.start(current)).authorizationUrl).toString(),
    );
    assert.strictEqual(yield* oauth.accessToken(current), "second");
    assert.deepStrictEqual(mock.tokenRequests, [
      { grant: "authorization_code", basic: true, secretInBody: false },
      { grant: "refresh_token", basic: true, secretInBody: false },
    ]);
    assert.isUndefined(yield* oauth.accessToken(server("someone-else")));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("shows only standard OAuth error codes from a token endpoint", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ tokenError: "see https://upstream.example/?token=abc" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "noisy",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const callback = approve((yield* oauth.start(server)).authorizationUrl);
    const error = yield* Effect.flip(oauth.complete(server, callback.toString()));
    assert.notInclude(error.detail, "upstream.example");
    assert.include(error.detail, "didn't accept the sign-in");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses a token endpoint off the trusted issuer's origin unless settings pin it", () =>
  Effect.gen(function* () {
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ tokenEndpointBase: elsewhere.base });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (tokenEndpoint?: string): ResolvedMcpServer => ({
      name: "split",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "client-secret", sensitive: true },
          ...(tokenEndpoint === undefined ? {} : { tokenEndpoint }),
        },
      },
    });
    // The issuer is the server's own, but its metadata sends the token exchange elsewhere.
    const refused = yield* Effect.flip(oauth.start(server()));
    assert.isTrue(refused.untrusted);
    const pinned = server(`${elsewhere.base}/token`);
    yield* oauth.complete(
      pinned,
      approve((yield* oauth.start(pinned)).authorizationUrl).toString(),
    );
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    // A pin matches only that exact address.
    const slashed = server(`${elsewhere.base}/token/`);
    assert.isTrue((yield* Effect.flip(oauth.start(slashed))).untrusted);
    // Unpinned again, the grant is retired before a refresh could send the secret there.
    assert.isUndefined(yield* oauth.accessToken(server()));
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("signs a registered client in where the issuer's metadata puts its endpoints", () =>
  Effect.gen(function* () {
    // As PlanetScale does: registration and tokens on another host than the issuer.
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ tokenEndpointBase: elsewhere.base });
    const server: ResolvedMcpServer = {
      name: "split",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    // The first token is near expiry, so it's refreshed, also at the issuer's token endpoint.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code", "refresh_token"]);
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const signedIn = Effect.fn("signedIn")(function* (server: ResolvedMcpServer) {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  yield* oauth.complete(server, approve((yield* oauth.start(server)).authorizationUrl).toString());
  return oauth;
});

it.effect("keeps a grant through a token-endpoint outage, and forgets one the issuer refuses", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "flaky",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);

    // The upstream refused "first" and the token endpoint is down: no token now, grant kept.
    mock.refresh = { status: 503, body: {} };
    assert.isUndefined(yield* oauth.accessToken(server, "first"));
    assert.isTrue(yield* oauth.holdsToken(server));

    // Back up, and answering without `expires_in`: the new token carries no old expiry.
    mock.refresh = { status: 200, body: { access_token: "third" } };
    assert.strictEqual(yield* oauth.accessToken(server, "first"), "third");
    assert.strictEqual(yield* oauth.accessToken(server), "third");

    // A refused client is a settings problem: the grant stays for when it's fixed.
    mock.refresh = { status: 401, body: { error: "invalid_client" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isTrue(yield* oauth.holdsToken(server));

    // The issuer says the grant is gone for good: it is forgotten.
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isFalse(yield* oauth.holdsToken(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps a rotated grant when the request that started its refresh is cancelled", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "rotating",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);

    // The issuer retires "r" as it answers, and the caller stops before that answer lands.
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    mock.refresh = {
      status: 200,
      body: { access_token: "second", refresh_token: "r2", expires_in: 3600 },
    };
    mock.held = { arrived: arrived.resolve, release: release.promise };
    const request = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    yield* Effect.promise(() => arrived.promise);
    const waiting = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    const cancelling = yield* Fiber.interrupt(request).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    mock.held = undefined;
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    release.resolve();
    yield* Fiber.join(cancelling);

    // The refresh finished and saved: a caller waiting behind it never presents "r" again.
    assert.strictEqual(yield* Fiber.join(waiting), "second");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes an idle sign-in ahead of its expiry", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "idle",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    /** Resolves once the next refresh reaches the token endpoint, with no caller asking. */
    const nextRefresh = (accessToken: string) => {
      const arrived = Promise.withResolvers<void>();
      mock.refresh = { status: 200, body: { access_token: accessToken, expires_in: 3600 } };
      mock.held = { arrived: arrived.resolve, release: Promise.resolve() };
      return Effect.promise(() => arrived.promise);
    };
    const oauth = yield* signedIn(server);

    // The first token is already inside the margin: refreshed after the minimum wait.
    const second = nextRefresh("second");
    yield* TestClock.adjust("1 minute");
    yield* second;
    assert.strictEqual(yield* oauth.accessToken(server), "second");

    // Its replacement lasts an hour, so the next refresh comes five minutes before it ends.
    const third = nextRefresh("third");
    yield* TestClock.adjust("55 minutes");
    yield* third;
    assert.strictEqual(yield* oauth.accessToken(server), "third");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token", "refresh_token"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "retries background refresh with exponential backoff past token expiry during a transient outage",
  () =>
    Effect.gen(function* () {
      const mock = yield* oauthServer();
      const server: ResolvedMcpServer = {
        name: "outage",
        transport: { type: "http", url: mock.url, headers: [] },
      };
      const nextAttempt = (status: number, body: unknown) => {
        const arrived = Promise.withResolvers<void>();
        mock.refresh = { status, body };
        mock.held = { arrived: arrived.resolve, release: Promise.resolve() };
        return Effect.promise(() => arrived.promise);
      };
      // Waits for the in-flight HTTP call (15s timeout) to finish and refreshAhead to park (>= 60s).
      const expectBackgroundSleepMs = (expectedMs: number) =>
        TestClock.testClockWith((clock) =>
          Effect.promise(async () => {
            await expect
              .poll(
                () => {
                  const state = clock.stateUnsafe();
                  if (state.sleeps.length !== 1) return undefined;
                  const remaining = state.sleeps[0]![0] - state.timestamp;
                  return remaining >= 60_000 ? remaining : undefined;
                },
                { timeout: 5_000 },
              )
              .toBe(expectedMs);
          }),
        );

      const oauth = yield* signedIn(server);
      // Initial token (expires_in: 60) refreshes immediately to a 1-hour token ("second").
      assert.strictEqual(yield* oauth.accessToken(server), "second");
      yield* expectBackgroundSleepMs(55 * 60_000);

      // Start a transient outage that outlasts the 5-minute refresh margin past expiresAt (60m).
      const attempt1 = nextAttempt(503, {});
      yield* TestClock.adjust("55 minutes");
      yield* attempt1;
      yield* expectBackgroundSleepMs(60_000);

      // Failure 2 at T=56m -> 2m backoff.
      const attempt2 = nextAttempt(503, {});
      yield* TestClock.adjust("59 seconds");
      assert.lengthOf(mock.grants, 3);
      yield* TestClock.adjust("1 second");
      yield* attempt2;
      yield* expectBackgroundSleepMs(2 * 60_000);

      // Failure 3 at T=58m -> 4m backoff (next attempt lands at T=62m, past expiresAt=60m).
      const attempt3 = nextAttempt(503, {});
      yield* TestClock.adjust("119 seconds");
      assert.lengthOf(mock.grants, 4);
      yield* TestClock.adjust("1 second");
      yield* attempt3;
      yield* expectBackgroundSleepMs(4 * 60_000);

      // Failure 4 at T=62m (past expiresAt: usable is undefined, refresh token stays stored) -> 8m backoff.
      const attempt4 = nextAttempt(503, {});
      yield* TestClock.adjust("239 seconds");
      assert.lengthOf(mock.grants, 5);
      yield* TestClock.adjust("1 second");
      yield* attempt4;
      assert.isTrue(yield* oauth.holdsToken(server));
      yield* expectBackgroundSleepMs(8 * 60_000);

      // Failure 5 at T=70m -> 16m backoff; Failure 6 at T=86m -> capped at 30m backoff.
      const attempt5 = nextAttempt(503, {});
      yield* TestClock.adjust("479 seconds");
      assert.lengthOf(mock.grants, 6);
      yield* TestClock.adjust("1 second");
      yield* attempt5;
      yield* expectBackgroundSleepMs(16 * 60_000);

      const attempt6 = nextAttempt(503, {});
      yield* TestClock.adjust("16 minutes");
      yield* attempt6;
      yield* expectBackgroundSleepMs(30 * 60_000);

      // Issuer recovers before T=116m: background retry succeeds automatically and resets schedule to 55m.
      const attempt7 = nextAttempt(200, { access_token: "recovered", expires_in: 3600 });
      yield* TestClock.adjust("1799 seconds");
      assert.lengthOf(mock.grants, 8);
      yield* TestClock.adjust("1 second");
      yield* attempt7;
      yield* expectBackgroundSleepMs(55 * 60_000);
      assert.strictEqual(yield* oauth.accessToken(server), "recovered");
      // 1 auth_code + 1 initial refresh + 6 failed retries + 1 successful recovery = 9 total token calls.
      assert.lengthOf(mock.grants, 9);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "stops background refresh permanently when the issuer rejects the grant, and keeps retrying after a refused access token during an outage",
  () =>
    Effect.gen(function* () {
      const mock = yield* oauthServer();
      const server: ResolvedMcpServer = {
        name: "rejected-or-refused",
        transport: { type: "http", url: mock.url, headers: [] },
      };
      const nextAttempt = (status: number, body: unknown) => {
        const arrived = Promise.withResolvers<void>();
        mock.refresh = { status, body };
        mock.held = { arrived: arrived.resolve, release: Promise.resolve() };
        return Effect.promise(() => arrived.promise);
      };
      const expectBackgroundSleepMs = (expectedMs: number) =>
        TestClock.testClockWith((clock) =>
          Effect.promise(async () => {
            await expect
              .poll(
                () => {
                  const state = clock.stateUnsafe();
                  if (state.sleeps.length !== 1) return undefined;
                  const remaining = state.sleeps[0]![0] - state.timestamp;
                  return remaining >= 60_000 ? remaining : undefined;
                },
                { timeout: 5_000 },
              )
              .toBe(expectedMs);
          }),
        );
      const waitForNoSleeps = TestClock.testClockWith((clock) =>
        Effect.promise(async () => {
          await expect.poll(() => clock.stateUnsafe().sleeps.length, { timeout: 5_000 }).toBe(0);
        }),
      );

      const oauth = yield* signedIn(server);
      assert.strictEqual(yield* oauth.accessToken(server), "second");
      yield* expectBackgroundSleepMs(55 * 60_000);

      // Upstream refuses "second" while the token endpoint has a transient 503: usable is undefined,
      // grant stays stored, and background refresh re-arms with retry backoff (60s) instead of waiting 55m.
      mock.refresh = { status: 503, body: {} };
      assert.isUndefined(yield* oauth.accessToken(server, "second"));
      assert.isTrue(yield* oauth.holdsToken(server));
      yield* expectBackgroundSleepMs(60_000);

      // Another transient background failure advances backoff to 2m; a foreground retry during backoff
      // must not reset the 2m timer back to 1m.
      const backoffFailure = nextAttempt(503, {});
      yield* TestClock.adjust("1 minute");
      yield* backoffFailure;
      yield* expectBackgroundSleepMs(2 * 60_000);
      mock.held = undefined;
      assert.isUndefined(yield* oauth.accessToken(server, "second"));
      yield* expectBackgroundSleepMs(2 * 60_000);

      // When the issuer responds invalid_grant on the next retry, background refresh stops permanently.
      const rejected = nextAttempt(400, { error: "invalid_grant" });
      yield* TestClock.adjust("2 minutes");
      yield* rejected;
      yield* waitForNoSleeps;
      const grantsAfterRejection = mock.grants.length;
      yield* TestClock.adjust("2 hours");
      assert.strictEqual(mock.grants.length, grantsAfterRejection);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "arms background retry from a cold expired stored grant and keeps a concurrent re-sign-in or sign-out atomic",
  () =>
    Effect.gen(function* () {
      const mock = yield* oauthServer();
      const server: ResolvedMcpServer = {
        name: "cold-and-concurrent",
        transport: { type: "http", url: mock.url, headers: [] },
      };
      const store = yield* ServerSecretStore.ServerSecretStore;
      const digest = yield* Digest.Digest;
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const expectBackgroundSleepMs = (expectedMs: number) =>
        TestClock.testClockWith((clock) =>
          Effect.promise(async () => {
            await expect
              .poll(
                () => {
                  const state = clock.stateUnsafe();
                  if (state.sleeps.length !== 1) return undefined;
                  const remaining = state.sleeps[0]![0] - state.timestamp;
                  return remaining >= 60_000 ? remaining : undefined;
                },
                { timeout: 5_000 },
              )
              .toBe(expectedMs);
          }),
        );
      const waitForNoSleeps = TestClock.testClockWith((clock) =>
        Effect.promise(async () => {
          await expect.poll(() => clock.stateUnsafe().sleeps.length, { timeout: 5_000 }).toBe(0);
        }),
      );

      // Seed an already-expired stored grant as after a server restart (empty backgroundGrants).
      const hash = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${server.name}\u0000${mock.url}`),
      );
      yield* store.set(
        `mcp-client-oauth-${hash.slice(0, 32)}`,
        new TextEncoder().encode(
          JSON.stringify({
            accessToken: "expired-before-boot",
            refreshToken: "r-cold",
            expiresAt: 1,
            tokenEndpoint: `${mock.base}/token`,
            clientId: "registered",
            issuer: mock.base,
            resource: mock.url,
            url: mock.url,
          }),
        ),
      );
      yield* TestClock.adjust("5 seconds");

      // First foreground read hits 503 on the cold expired grant: arms 60s retry and recovers in background.
      mock.refresh = { status: 503, body: {} };
      assert.isUndefined(yield* oauth.accessToken(server));
      yield* expectBackgroundSleepMs(60_000);
      const recovered = Promise.withResolvers<void>();
      mock.refresh = { status: 200, body: { access_token: "cold-recovered", expires_in: 3600 } };
      mock.held = { arrived: recovered.resolve, release: Promise.resolve() };
      yield* TestClock.adjust("1 minute");
      yield* Effect.promise(() => recovered.promise);
      yield* expectBackgroundSleepMs(55 * 60_000);
      assert.strictEqual(yield* oauth.accessToken(server), "cold-recovered");

      // Concurrent re-sign-in (without signOut) while a foreground refresh returns invalid_grant must
      // never clobber or kill the new sign-in's background refresh.
      const callback = approve((yield* oauth.start(server)).authorizationUrl).toString();
      const refreshArrived = Promise.withResolvers<void>();
      const releaseRefresh = Promise.withResolvers<void>();
      mock.refresh = { status: 400, body: { error: "invalid_grant" } };
      mock.held = { arrived: refreshArrived.resolve, release: releaseRefresh.promise };
      const failingRefresh = yield* oauth
        .accessToken(server, "cold-recovered")
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => refreshArrived.promise);
      const reSignIn = yield* oauth.complete(server, callback).pipe(Effect.forkChild);
      mock.held = undefined;
      mock.refresh = undefined;
      releaseRefresh.resolve();
      assert.isUndefined(yield* Fiber.join(failingRefresh));
      yield* Fiber.join(reSignIn);
      // Grant B from `complete()` has expires_in: 60 -> background refresh stays armed at 60s.
      yield* expectBackgroundSleepMs(60_000);

      // Sign-out racing an in-flight refresh clears the stored grant and leaves zero background sleeps.
      const signOutRefreshArrived = Promise.withResolvers<void>();
      const releaseSignOutRefresh = Promise.withResolvers<void>();
      mock.refresh = { status: 200, body: { access_token: "raced-rotate", expires_in: 3600 } };
      mock.held = {
        arrived: signOutRefreshArrived.resolve,
        release: releaseSignOutRefresh.promise,
      };
      const racingRefresh = yield* oauth.accessToken(server).pipe(Effect.forkChild);
      yield* Effect.promise(() => signOutRefreshArrived.promise);
      const signingOut = yield* oauth.signOut(server).pipe(Effect.forkChild);
      mock.held = undefined;
      releaseSignOutRefresh.resolve();
      yield* Fiber.join(racingRefresh);
      yield* Fiber.join(signingOut);
      assert.isFalse(yield* oauth.holdsToken(server));
      yield* waitForNoSleeps;
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "retries a refused grant without expires_in during an outage and retires rejected refresh tokens while preserving an unexpired access token",
  () =>
    Effect.gen(function* () {
      const mock = yield* oauthServer();
      const server: ResolvedMcpServer = {
        name: "no-expiry-and-retired-refresh",
        transport: { type: "http", url: mock.url, headers: [] },
      };
      const oauth = yield* signedIn(server);
      const expectBackgroundSleepMs = (expectedMs: number) =>
        TestClock.testClockWith((clock) =>
          Effect.promise(async () => {
            await expect
              .poll(
                () => {
                  const state = clock.stateUnsafe();
                  if (state.sleeps.length !== 1) return undefined;
                  const remaining = state.sleeps[0]![0] - state.timestamp;
                  return remaining >= 60_000 ? remaining : undefined;
                },
                { timeout: 5_000 },
              )
              .toBe(expectedMs);
          }),
        );
      const waitForNoSleeps = TestClock.testClockWith((clock) =>
        Effect.promise(async () => {
          await expect.poll(() => clock.stateUnsafe().sleeps.length, { timeout: 5_000 }).toBe(0);
        }),
      );

      // Refresh returns a token without expires_in (still keeping the refresh token); no timer is armed.
      mock.refresh = { status: 200, body: { access_token: "timeless" } };
      assert.strictEqual(yield* oauth.accessToken(server, "first"), "timeless");
      yield* waitForNoSleeps;

      // Upstream refuses "timeless" during an issuer outage: arms a 60s background retry despite no expires_in.
      mock.refresh = { status: 503, body: {} };
      assert.isUndefined(yield* oauth.accessToken(server, "timeless"));
      yield* expectBackgroundSleepMs(60_000);

      // An unrefused status()/accessToken() read before the retry wakes must keep the retry armed.
      assert.strictEqual(yield* oauth.status(server), "signedIn");
      assert.strictEqual(yield* oauth.accessToken(server), "timeless");
      yield* expectBackgroundSleepMs(60_000);

      // Background retry recovers with another token omitting expires_in, then stops cleanly.
      const recovered = Promise.withResolvers<void>();
      mock.refresh = { status: 200, body: { access_token: "timeless-recovered" } };
      mock.held = { arrived: recovered.resolve, release: Promise.resolve() };
      yield* TestClock.adjust("1 minute");
      yield* Effect.promise(() => recovered.promise);
      mock.held = undefined;
      yield* waitForNoSleeps;
      assert.strictEqual(yield* oauth.accessToken(server), "timeless-recovered");

      // Rotate to an expiring grant (60s -> inside 5m refresh window), then reject refresh while unexpired.
      mock.refresh = { status: 200, body: { access_token: "expiring", expires_in: 60 } };
      assert.strictEqual(yield* oauth.accessToken(server, "timeless-recovered"), "expiring");
      mock.refresh = { status: 400, body: { error: "invalid_grant" } };
      // Still unexpired: usable access token is returned, background loop stops, and refresh token is retired.
      assert.strictEqual(yield* oauth.accessToken(server), "expiring");
      yield* waitForNoSleeps;
      assert.isTrue(yield* oauth.holdsToken(server));

      // Once the access token expires, holdsToken() returns false without waiting on another refresh call.
      yield* TestClock.adjust("2 minutes");
      assert.isFalse(yield* oauth.holdsToken(server));
      assert.isUndefined(yield* oauth.accessToken(server));
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "adopts out-of-band store updates in background refresh and clears stale refusedAccessToken",
  () =>
    Effect.gen(function* () {
      const mock = yield* oauthServer();
      const server: ResolvedMcpServer = {
        name: "external-store-update",
        transport: { type: "http", url: mock.url, headers: [] },
      };
      const store = yield* ServerSecretStore.ServerSecretStore;
      const digest = yield* Digest.Digest;
      const oauth = yield* signedIn(server);
      const hash = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${server.name}\u0000${mock.url}`),
      );
      const key = `mcp-client-oauth-${hash.slice(0, 32)}`;
      const expectBackgroundSleepMs = (expectedMs: number) =>
        TestClock.testClockWith((clock) =>
          Effect.promise(async () => {
            await expect
              .poll(
                () => {
                  const state = clock.stateUnsafe();
                  if (state.sleeps.length !== 1) return undefined;
                  const remaining = state.sleeps[0]![0] - state.timestamp;
                  return remaining >= 60_000 ? remaining : undefined;
                },
                { timeout: 5_000 },
              )
              .toBe(expectedMs);
          }),
        );

      // Initial sign-in expires in 60s -> armed at 60s. Another process replaces it with a 60m grant.
      yield* expectBackgroundSleepMs(60_000);
      const now = yield* Clock.currentTimeMillis;
      const externalExpiresAt = now + 61 * 60_000;
      yield* store.set(
        key,
        new TextEncoder().encode(
          JSON.stringify({
            accessToken: "external-fresh",
            refreshToken: "r-ext-1",
            expiresAt: externalExpiresAt,
            tokenEndpoint: `${mock.base}/token`,
            clientId: "registered",
            issuer: mock.base,
            resource: mock.url,
            url: mock.url,
          }),
        ),
      );

      // Background fiber wakes at 1m, sees the out-of-band fresh grant, and adopts its 55m schedule
      // instead of exiting and leaving backgroundGrants orphaned.
      yield* TestClock.adjust("1 minute");
      yield* expectBackgroundSleepMs(55 * 60_000);

      // Refuse "external-fresh" during an outage -> arms 60s retry with refusedAccessToken.
      mock.refresh = { status: 503, body: {} };
      assert.isUndefined(yield* oauth.accessToken(server, "external-fresh"));
      yield* expectBackgroundSleepMs(60_000);

      // Out-of-band replacement with the SAME expiresAt but a new access token clears retrying +
      // refusedAccessToken cleanly on background wake without re-refusing the new token.
      yield* store.set(
        key,
        new TextEncoder().encode(
          JSON.stringify({
            accessToken: "external-same-expiry",
            refreshToken: "r-ext-2",
            expiresAt: externalExpiresAt,
            tokenEndpoint: `${mock.base}/token`,
            clientId: "registered",
            issuer: mock.base,
            resource: mock.url,
            url: mock.url,
          }),
        ),
      );
      const grantsBeforeWake = mock.grants.length;
      yield* TestClock.adjust("1 minute");
      yield* expectBackgroundSleepMs(54 * 60_000);
      assert.strictEqual(mock.grants.length, grantsBeforeWake);
      assert.strictEqual(yield* oauth.accessToken(server), "external-same-expiry");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("stops background refresh on signOut even when secret store deletion fails", () => {
  const failingRemoveStoreLayer = Layer.effect(
    ServerSecretStore.ServerSecretStore,
    Effect.map(ServerSecretStore.ServerSecretStore, (real) =>
      ServerSecretStore.ServerSecretStore.of({
        ...real,
        remove: (name) =>
          Effect.fail(
            new ServerSecretStore.SecretStoreRemoveError({
              resource: name,
              cause: new Error("simulated keychain lock"),
            }),
          ),
      }),
    ),
  );
  const failingRemoveLayer = McpClientOAuth.layer.pipe(
    Layer.provideMerge(failingRemoveStoreLayer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "oni-mcp-oauth-rm-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
  );
  return Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "locked-store",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    const waitForNoSleeps = TestClock.testClockWith((clock) =>
      Effect.promise(async () => {
        await expect.poll(() => clock.stateUnsafe().sleeps.length, { timeout: 5_000 }).toBe(0);
      }),
    );

    const error = yield* Effect.flip(oauth.signOut(server));
    assert.include(error.detail, "Couldn't sign out");
    yield* waitForNoSleeps;
    const grantsAfterSignOut = mock.grants.length;
    yield* TestClock.adjust("2 hours");
    assert.strictEqual(mock.grants.length, grantsAfterSignOut);
  }).pipe(Effect.scoped, Effect.provide(failingRemoveLayer));
});

it.effect("keeps one grant per server address, even when two share a name", () =>
  Effect.gen(function* () {
    const first = yield* oauthServer();
    const second = yield* oauthServer();
    const named = (url: string): ResolvedMcpServer => ({
      name: "notes",
      transport: { type: "http", url, headers: [] },
    });
    const oauth = yield* signedIn(named(first.url));
    yield* signedIn(named(second.url));
    assert.isTrue(yield* oauth.holdsToken(named(first.url)));
    assert.isTrue(yield* oauth.holdsToken(named(second.url)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("finds metadata under an issuer's path and in a sign-in challenge", () =>
  Effect.gen(function* () {
    for (const discovery of ["oidc-appended", "challenge"] as const) {
      const mock = yield* oauthServer({ discovery });
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const server: ResolvedMcpServer = {
        name: `found-${discovery}`,
        transport: { type: "http", url: mock.url, headers: [] },
      };
      assert.strictEqual(yield* oauth.status(server), "signedOut", discovery);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "signs in a hand-registered client with a fixed callback port and an origin resource",
  () =>
    Effect.gen(function* () {
      const mock = yield* oauthServer({ discovery: "slack", noRegistration: true });
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const server: ResolvedMcpServer = {
        name: "chat",
        transport: {
          type: "http",
          url: mock.url,
          headers: [],
          oauth: { clientId: "claude-client", callbackPort: 3118 },
        },
      };
      assert.strictEqual(yield* oauth.status(server), "signedOut");
      const approved = new URL((yield* oauth.start(server)).authorizationUrl);
      assert.strictEqual(approved.searchParams.get("client_id"), "claude-client");
      assert.strictEqual(
        approved.searchParams.get("redirect_uri"),
        "http://localhost:3118/callback",
      );
      assert.strictEqual(approved.searchParams.get("resource"), mock.base);
      // An address bar can hide the scheme, which `localhost:` must not be read as.
      yield* oauth.complete(server, approve(approved.toString()).toString().replace("http://", ""));
      assert.strictEqual(mock.tokenForms[0]?.get("redirect_uri"), "http://localhost:3118/callback");
      assert.strictEqual(mock.tokenForms[0]?.get("resource"), mock.base);
      assert.strictEqual(yield* oauth.status(server), "signedIn");
      assert.strictEqual(yield* oauth.accessToken(server), "second");
      assert.strictEqual(mock.tokenForms[1]?.get("resource"), mock.base);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("takes no metadata naming a resource that doesn't cover the server's URL", () =>
  Effect.gen(function* () {
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const elsewhere = [
      (base: string) => `${base}/other`,
      (base: string) => `${base}/mc`,
      (base: string) => `${base}?tenant=a`,
      (base: string) => `${base}#`,
      (base: string) => `${base}?`,
      (base: string) => base.replace("://", "://@"),
      (base: string) => `${base}/other/..`,
      (base: string) => ` ${base}`,
      (base: string) => base.replace(/:\d+$/, ":1"),
      () => "https://example.com",
    ];
    for (const [index, resource] of elsewhere.entries()) {
      const mock = yield* oauthServer({ resource });
      const server: ResolvedMcpServer = {
        name: `elsewhere-${index}`,
        transport: { type: "http", url: mock.url, headers: [] },
      };
      assert.strictEqual(yield* oauth.status(server), "noSignIn", resource(mock.base));
    }
    // A document a challenge names off `/.well-known` may be the path's own: it names only itself.
    const challenged = yield* oauthServer({ discovery: "challenge", resource: (base) => base });
    const above: ResolvedMcpServer = {
      name: "above",
      transport: { type: "http", url: challenged.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(above), "noSignIn");
    // Nor under `/.well-known` by an encoded `/` a proxy would route back to the path's document.
    const encoded = yield* oauthServer({
      discovery: "challenge",
      resource: (base) => base,
      challengeTo: "/.well-known/oauth-protected-resource/..%2F..%2Fprm",
    });
    const smuggled: ResolvedMcpServer = {
      name: "smuggled",
      transport: { type: "http", url: encoded.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(smuggled), "noSignIn");
    // Without a challenge, the origin's own document still serves.
    const originOnly = yield* oauthServer({ discovery: "origin" });
    const plain: ResolvedMcpServer = {
      name: "origin-only",
      transport: { type: "http", url: originOnly.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(plain), "signedOut");
    // The server's own URL, a query and all, still names it.
    const mock = yield* oauthServer({ resource: (base) => `${base}/mcp?v=2` });
    const server: ResolvedMcpServer = {
      name: "queried",
      transport: { type: "http", url: `${mock.url}?v=2`, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "signedOut");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("reads no metadata past its size limit", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ oversizedMetadata: true });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "huge",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "noSignIn");
    // Nothing listening is told apart from a server without a sign-in.
    mock.close();
    assert.strictEqual(yield* oauth.status(server), "unreachable");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("authenticates a confidential client with Basic when the server lists no method", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "default-basic",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: { clientId: "mine", clientSecret: { value: "client-secret", sensitive: true } },
      },
    };
    yield* signedIn(server);
    assert.deepStrictEqual(mock.tokenRequests, [
      { grant: "authorization_code", basic: true, secretInBody: false },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a server can't point discovery or registration at this machine", () =>
  Effect.gen(function* () {
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const fetched: Array<string> = [];
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const remote = (index: number) => `https://mcp${index}.example/mcp`;
    const pivots: ReadonlyArray<{
      readonly server?: string;
      readonly issuer?: string;
      readonly authorization?: string;
      readonly token?: string;
      readonly registration?: string;
    }> = [
      { registration: "http://127.0.0.1:2375/containers/create" },
      { registration: "https://[::ffff:127.0.0.1]/register" },
      { registration: "https://0.0.0.0/register" },
      { registration: "https://[::]/register" },
      { registration: "https://localhost./register" },
      { issuer: "http://127.0.0.1:2375" },
      { token: "http://127.0.0.1:2375/token" },
      { authorization: "http://localhost:2375/authorize" },
      // A server on this machine may use it, but never an unspecified address.
      { server: "http://127.0.0.2:3000/mcp", registration: "https://0.0.0.0/register" },
      { server: "http://127.0.0.3:3000/mcp", registration: "https://[::]/register" },
      { server: "http://127.0.0.4:3000/mcp", token: "https://[::ffff:0.0.0.0]/token" },
    ];
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      fetched.push(url.href);
      const pivot = pivots.find(
        (candidate, index) => new URL(candidate.server ?? remote(index)).origin === url.origin,
      );
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
        return json({
          resource: `${url.origin}/mcp`,
          authorization_servers: [pivot?.issuer ?? url.origin],
        });
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return json({
          issuer: url.origin,
          authorization_endpoint: pivot?.authorization ?? `${url.origin}/authorize`,
          token_endpoint: pivot?.token ?? `${url.origin}/token`,
          registration_endpoint: pivot?.registration,
        });
      return new Response("{}", { status: 404 });
    };
    for (const [index, pivot] of pivots.entries()) {
      const server: ResolvedMcpServer = {
        name: "pivot",
        transport: { type: "http", url: pivot.server ?? remote(index), headers: [] },
      };
      const refused = yield* Effect.flip(oauth.start(server)).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
      );
      // Refused for every client, so the agent's own sign-in can't go there instead.
      assert.isTrue(refused.untrusted, JSON.stringify(pivot));
      const status = yield* oauth
        .status(server)
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));
      assert.strictEqual(status, "noSignIn", JSON.stringify(pivot));
      const target = new URL(
        pivot.issuer ?? pivot.authorization ?? pivot.token ?? pivot.registration!,
      );
      assert.deepStrictEqual(
        fetched.filter((href) => new URL(href).host === target.host),
        [],
        JSON.stringify(pivot),
      );
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "uses no saved grant naming an address discovery now refuses, and asks nothing of one",
  () =>
    Effect.gen(function* () {
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const digest = yield* Digest.Digest;
      const fetched: Array<string> = [];
      const fakeFetch: typeof globalThis.fetch = async (input) => {
        fetched.push(input instanceof Request ? input.url : String(input));
        return new Response("{}", { status: 404 });
      };
      const url = "https://mcp.example/mcp";
      const server: ResolvedMcpServer = {
        name: "old",
        transport: { type: "http", url, headers: [] },
      };
      const key = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(`old\u0000${url}`),
      );
      // Saved before discovery was checked: a remote server's token endpoint on this machine.
      yield* store.set(
        `mcp-client-oauth-${key.slice(0, 32)}`,
        new TextEncoder().encode(
          JSON.stringify({
            accessToken: "old",
            refreshToken: "r",
            expiresAt: 0,
            tokenEndpoint: "http://127.0.0.1:2375/containers/create",
            clientId: "registered",
            issuer: "https://mcp.example",
            resource: url,
            url,
          }),
        ),
      );
      const metadata: ResolvedMcpServer = {
        name: "metadata",
        transport: { type: "http", url: "http://169.254.169.254/latest/meta-data/", headers: [] },
      };
      yield* Effect.gen(function* () {
        assert.isUndefined(yield* oauth.accessToken(server));
        assert.isFalse(yield* oauth.holdsToken(server));
        assert.isUndefined(yield* oauth.status(metadata));
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));
      assert.deepStrictEqual(fetched, []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses an authorization response another issuer sent (RFC 9207)", () =>
  Effect.gen(function* () {
    for (const issSupported of [false, true]) {
      const mock = yield* oauthServer({ issSupported });
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const server: ResolvedMcpServer = {
        name: "mixup",
        transport: { type: "http", url: mock.url, headers: [] },
      };
      const callback = approve((yield* oauth.start(server)).authorizationUrl);
      const withParams = (...pairs: ReadonlyArray<readonly [string, string]>) => {
        const pasted = new URL(callback);
        for (const [name, value] of pairs) pasted.searchParams.append(name, value);
        return pasted;
      };
      const other = "https://honest-as.example";
      const refusedCallbacks = [
        withParams(["iss", other]),
        // A redirect URI with its own query adds a second value; neither is taken.
        withParams(["iss", mock.base], ["iss", other]),
        withParams(["iss", other], ["iss", mock.base]),
        withParams(["iss", mock.base], ["state", callback.searchParams.get("state")!]),
        withParams(["iss", mock.base], ["code", "other"]),
        withParams(["iss", `${mock.base}/`]),
        withParams(["iss", ""]),
        // A server that promised `iss` sends it every time; one without it isn't from that server.
        ...(issSupported ? [callback] : []),
      ];
      for (const pasted of refusedCallbacks) {
        const refused = yield* Effect.flip(oauth.complete(server, pasted.toString()));
        assert.include(refused.detail, "isn't from this sign-in", pasted.toString());
      }
      assert.deepStrictEqual(mock.grants, [], `issSupported: ${issSupported}`);
      // Compared exactly as the metadata names the issuer, without a trailing slash.
      callback.searchParams.set("iss", mock.base);
      yield* oauth.complete(server, callback.toString());
      assert.deepStrictEqual(mock.grants, ["authorization_code"]);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "single-refresher coordinator suppresses non-owner refresh storms, defers invalid_grant deletion, and allows failover takeover",
  () => {
    let ownership: "owner" | "defer" | "takeover" = "defer";
    const refreshedCalls: Array<{ readonly secretKey: string; readonly tookOver: boolean }> = [];
    const coordinator: McpClientOAuth.McpOAuthSyncCoordinator["Service"] = {
      shouldArmBackgroundRefresh: () => Effect.sync(() => ownership === "owner"),
      beforeOnDemandRefresh: () => Effect.sync(() => (ownership === "defer" ? "defer" : "allow")),
      onGrantRefreshed: (secretKey, tookOver) =>
        Effect.sync(() => {
          refreshedCalls.push({ secretKey, tookOver });
        }),
      allowForgetOnRejectedRefresh: () => Effect.sync(() => ownership === "owner"),
    };
    const coordinatedLayer = McpClientOAuth.layer.pipe(
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "oni-mcp-oauth-coord-" })),
      Layer.provideMerge(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          FetchHttpClient.layer,
          Layer.succeed(McpClientOAuth.McpOAuthSyncCoordinator, coordinator),
        ),
      ),
    );
    return Effect.gen(function* () {
      const mock = yield* oauthServer();
      const server: ResolvedMcpServer = {
        name: "slack",
        transport: { type: "http", url: mock.url, headers: [] },
      };

      const oauth = yield* McpClientOAuth.McpClientOAuth;
      // Fresh interactive sign-in claims ownership and records onGrantRefreshed(key, true).
      const { authorizationUrl } = yield* oauth.start(server);
      yield* oauth.complete(server, approve(authorizationUrl).toString());
      assert.deepStrictEqual(mock.grants, ["authorization_code"]);
      assert.strictEqual(refreshedCalls.length, 1);
      assert.isTrue(refreshedCalls[0]!.tookOver);

      // Token expires in 60s (inside the 5-minute refresh margin).
      // While ownership is "defer" (another member is the refresher), accessToken MUST NOT hit the token endpoint
      // and MUST still return the cached valid access token.
      ownership = "defer";
      assert.strictEqual(yield* oauth.accessToken(server), "first");
      assert.deepStrictEqual(mock.grants, ["authorization_code"]);

      // Proactive refreshAhead MUST skip when non-owner.
      const beforeAdvance = mock.grants.length;
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(mock.grants.length, beforeAdvance);

      // Once owner is unreachable past grace ("takeover"), accessToken refreshes and reports tookOver: true.
      ownership = "takeover";
      assert.strictEqual(yield* oauth.accessToken(server), "second");
      assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);
      assert.strictEqual(refreshedCalls.length, 2);
      assert.isTrue(refreshedCalls[1]!.tookOver);

      // When a non-owner fails with invalid_grant (e.g. token race before replication arrived),
      // it MUST defer rather than calling forget() and wiping the local grant.
      const failingMock = yield* oauthServer({ tokenError: "invalid_grant" });
      const failingServer: ResolvedMcpServer = {
        name: "linear",
        transport: { type: "http", url: failingMock.url, headers: [] },
      };
      const store = yield* ServerSecretStore.ServerSecretStore;
      const digest = yield* Digest.Digest;
      const linearHash = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(`linear\u0000${failingMock.url}`),
      );
      const linearSecretKey = `mcp-client-oauth-${linearHash.slice(0, 32)}`;
      const now = yield* Clock.currentTimeMillis;
      yield* store.set(
        linearSecretKey,
        new TextEncoder().encode(
          JSON.stringify({
            accessToken: "expired-tok",
            refreshToken: "stale-rt",
            expiresAt: now - 120_000,
            tokenEndpoint: `${failingMock.base}/token`,
            clientId: "registered",
            issuer: failingMock.base,
            resource: failingMock.url,
            url: failingMock.url,
          }),
        ),
      );
      ownership = "takeover";
      // Non-owner takeover hitting invalid_grant MUST NOT erase the stored grant!
      assert.isUndefined(yield* oauth.accessToken(failingServer));
      assert.isTrue(yield* oauth.holdsToken(failingServer));

      // Owner hitting invalid_grant DOES forget the revoked grant.
      ownership = "owner";
      assert.isUndefined(yield* oauth.accessToken(failingServer));
      assert.isFalse(yield* oauth.holdsToken(failingServer));
    }).pipe(Effect.scoped, Effect.provide(coordinatedLayer));
  },
);
