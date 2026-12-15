import { CLIENT_VERSION_HEADER } from "@onicode/contracts";
import { layerRemoteHttpClient } from "@onicode/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

import { APP_VERSION } from "~/branding";
import { readDesktopPrimaryBearerToken } from "./desktopAuth";

function withPrimaryBearerToken(client: HttpClient.HttpClient): HttpClient.HttpClient {
  return client.pipe(
    HttpClient.mapRequestEffect((request) =>
      Effect.tryPromise({
        try: readDesktopPrimaryBearerToken,
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      }).pipe(
        Effect.map((bearerToken) => {
          const withVersion = HttpClientRequest.setHeader(
            request,
            CLIENT_VERSION_HEADER,
            APP_VERSION,
          );
          return bearerToken
            ? HttpClientRequest.bearerToken(withVersion, bearerToken)
            : withVersion;
        }),
      ),
    ),
  );
}

export function layerForCurrentOrigin() {
  return Layer.unwrap(
    Effect.sync(() => {
      const layerBearerClient = Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, withPrimaryBearerToken),
      ).pipe(Layer.provide(layerRemoteHttpClient(globalThis.fetch)));

      return Layer.merge(
        layerBearerClient,
        Layer.succeed(FetchHttpClient.RequestInit, { credentials: "omit" }),
      );
    }),
  );
}

export const layer = layerForCurrentOrigin();
