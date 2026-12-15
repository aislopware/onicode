import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  CLIENT_VERSION_HEADER,
  EnvironmentHttpApi,
} from "@onicode/contracts";
import packageJson from "../../package.json" with { type: "json" };
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as AuthHttp from "./http.ts";
import * as TailnetAccess from "../tailnet/TailnetAccess.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerVersionPolicy from "../versionPolicy.ts";

class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "oni-auth-http-test-" });

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
const layerRoutes = HttpApiBuilder.layer(AuthTestApi).pipe(
  Layer.provide(AuthHttp.layer),
  Layer.provide(TailnetAccess.layerUnavailable),
  Layer.provide(AuthHttp.layerAuthenticatedAuth),
  Layer.provideMerge(layerEnvironmentAuth),
  Layer.provide(layerConfig),
  Layer.provideMerge(
    HttpPlatform.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(Etag.layerWeak),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("rejects a token exchange that only requests retired scopes", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.die("Not used by these routes."),
      remove: () => Effect.void,
    });
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
    );
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (environment) =>
        Effect.promise(async () => {
          const response = await environment.handler(
            new Request("http://127.0.0.1/oauth/token", {
              method: "POST",
              headers: { [CLIENT_VERSION_HEADER]: packageJson.version },
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: "unused-pairing-credential",
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
                scope: "review:write",
              }),
            }),
            requestContext,
          );
          expect(response.status).toBe(400);
          expect(await response.json()).toMatchObject({ reason: "invalid_scope" });
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reports expired and revoked sessions on 401 without revealing unverified tokens", () =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(layerEnvironmentAuth),
        Layer.provide(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const serverAuth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const client = Context.get(services, HttpClient.HttpClient);

    const expired = yield* serverAuth.issueSession();
    const revoked = yield* serverAuth.issueSession();
    yield* serverAuth.revokeSession(revoked.sessionId);

    const ticket = (authorization: string) =>
      client
        .execute(
          HttpClientRequest.post("/api/auth/websocket-ticket/rpc").pipe(
            HttpClientRequest.setHeader("authorization", authorization),
            HttpClientRequest.setHeader(CLIENT_VERSION_HEADER, packageJson.version),
          ),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.json.pipe(Effect.map((body) => ({ status: response.status, body }))),
          ),
        );

    const revokedReply = yield* ticket(`Bearer ${revoked.token}`);
    expect(revokedReply.status).toBe(401);
    expect(revokedReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_revoked",
    });

    yield* TestClock.adjust("31 days");
    const expiredReply = yield* ticket(`Bearer ${expired.token}`);
    expect(expiredReply.status).toBe(401);
    expect(expiredReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
    });

    const forgedReply = yield* ticket("Bearer forged.token");
    expect(forgedReply.status).toBe(401);
    expect(forgedReply.body).toMatchObject({
      code: "auth_invalid",
      reason: "invalid_credential",
    });
    expect(forgedReply.body).not.toHaveProperty("credentialFailureReason");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "enforces strict version sync and update-only ticket recovery on auth HTTP endpoints",
  () =>
    Effect.gen(function* () {
      const versionedRoutes = HttpApiBuilder.layer(AuthTestApi).pipe(
        Layer.provide(AuthHttp.layer),
        Layer.provide(TailnetAccess.layerUnavailable),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provide(
          ServerVersionPolicy.layerTest({
            serverVersion: "0.40.0",
            cliMinClientVersion: "0.40.0",
            serverCanSelfUpdate: true,
          }),
        ),
        Layer.provideMerge(layerEnvironmentAuth),
        Layer.provide(layerConfig),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const services = yield* Layer.build(
        HttpRouter.serve(versionedRoutes, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provideMerge(layerEnvironmentAuth),
          Layer.provide(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const serverAuth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
      const client = Context.get(services, HttpClient.HttpClient);

      const session = yield* serverAuth.issueSession();
      const pairing = yield* serverAuth.issuePairingCredential();

      // Older client is rejected with 426 before burning the one-time pairing credential.
      const olderPair = yield* client.execute(
        HttpClientRequest.post("/oauth/token").pipe(
          HttpClientRequest.setHeader(CLIENT_VERSION_HEADER, "0.39.0"),
          HttpClientRequest.bodyUrlParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token: pairing.credential,
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
          }),
        ),
      );
      expect(olderPair.status).toBe(426);
      expect(yield* olderPair.json).toMatchObject({
        code: "version_incompatible",
        reason: "client_below_min_version",
        outdatedSide: "client",
        action: "update_client",
        serverVersion: "0.40.0",
        clientVersion: "0.39.0",
        minClientVersion: "0.40.0",
      });

      // Newer client cannot mint a normal RPC ticket...
      const newerRpcTicket = yield* client.execute(
        HttpClientRequest.post("/api/auth/websocket-ticket/rpc").pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${session.token}`),
          HttpClientRequest.setHeader(CLIENT_VERSION_HEADER, "0.41.0"),
        ),
      );
      expect(newerRpcTicket.status).toBe(426);
      expect(yield* newerRpcTicket.json).toMatchObject({
        code: "version_incompatible",
        reason: "server_outdated",
        outdatedSide: "server",
        action: "update_server",
      });

      // ...but CAN mint an update-only ticket to upgrade the older server, and read session state.
      const newerUpdateTicket = yield* client.execute(
        HttpClientRequest.post("/api/auth/websocket-ticket/update").pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${session.token}`),
          HttpClientRequest.setHeader(CLIENT_VERSION_HEADER, "0.41.0"),
        ),
      );
      expect(newerUpdateTicket.status).toBe(200);

      const newerSession = yield* client.execute(
        HttpClientRequest.get("/api/auth/session").pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${session.token}`),
          HttpClientRequest.setHeader(CLIENT_VERSION_HEADER, "0.41.0"),
        ),
      );
      expect(newerSession.status).toBe(200);

      // And the unburned pairing code still works for a matching client version.
      const matchingPair = yield* client.execute(
        HttpClientRequest.post("/oauth/token").pipe(
          HttpClientRequest.setHeader(CLIENT_VERSION_HEADER, "0.40.0"),
          HttpClientRequest.bodyUrlParams({
            grant_type: AuthTokenExchangeGrantType,
            subject_token: pairing.credential,
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
          }),
        ),
      );
      expect(matchingPair.status).toBe(200);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
