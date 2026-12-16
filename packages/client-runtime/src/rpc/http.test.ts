import { describe, expect, it } from "@effect/vitest";
import { CLIENT_VERSION_HEADER } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { ClientAppVersion } from "../platform/capabilities.ts";
import { makeEnvironmentHttpApiGroupClient, makeEnvironmentHttpApiUrlBuilder } from "./http.ts";

interface RecordedRequest {
  readonly url: string;
  readonly clientVersionHeader: string | undefined;
}

const recordingClient = (requested: Array<RecordedRequest>) =>
  HttpClient.make((request, url) => {
    requested.push({
      url: url.toString(),
      clientVersionHeader: request.headers[CLIENT_VERSION_HEADER],
    });
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<RecordedRequest> = [];
      const toSecond: Array<RecordedRequest> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual([
        { url: "https://b.test/.well-known/onicode/environment", clientVersionHeader: undefined },
      ]);
      expect(toSecond).toEqual([
        { url: "https://a.test/.well-known/onicode/environment", clientVersionHeader: undefined },
      ]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/onicode/environment",
      );
    }).pipe(Effect.provideService(ClientAppVersion, "0.41.0")),
  );

  it.effect("attaches client version header to auth group unless explicitly omitted", () => {
    const requested: Array<RecordedRequest> = [];
    const httpClient = recordingClient(requested);
    return Effect.gen(function* () {
      const versionedAuth = yield* makeEnvironmentHttpApiGroupClient("https://a.test/", "auth");
      const legacyAuth = yield* makeEnvironmentHttpApiGroupClient("https://a.test/", "auth", {
        omitClientVersionHeader: true,
      });
      expect(legacyAuth).not.toBe(versionedAuth);
      expect(
        yield* makeEnvironmentHttpApiGroupClient("https://a.test/", "auth", {
          omitClientVersionHeader: true,
        }),
      ).toBe(legacyAuth);

      yield* Effect.ignore(
        versionedAuth.webSocketTicketFor({
          headers: { authorization: "Bearer token" },
          params: { use: "update" },
        }),
      );
      yield* Effect.ignore(
        legacyAuth.webSocketTicketFor({
          headers: { authorization: "Bearer token" },
          params: { use: "rpc" },
        }),
      );

      expect(requested).toEqual([
        {
          url: "https://a.test/api/auth/websocket-ticket/update",
          clientVersionHeader: "0.41.0",
        },
        {
          url: "https://a.test/api/auth/websocket-ticket/rpc",
          clientVersionHeader: undefined,
        },
      ]);
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(ClientAppVersion, "0.41.0"),
    );
  });
});
