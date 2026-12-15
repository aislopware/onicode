import {
  CLIENT_VERSION_HEADER,
  type EnvironmentId,
  EnvironmentHttpApi,
  type PushActivityRelayRequest,
  type PushDeviceId,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ServerVersionPolicy from "../versionPolicy.ts";
import * as PeerLinks from "./PeerLinks.ts";

const PeerLinkApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

export class PushActivityRelayError extends Schema.TaggedError<PushActivityRelayError>()(
  "PushActivityRelayError",
  { environmentId: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Agents could not be shown on ${this.environmentId}'s card: ${this.reason}.`;
  }
}

/** Hands this environment's agents to a linked environment whose card a device chose. */
export class PushActivityRelay extends Context.Service<
  PushActivityRelay,
  {
    /** The devices whose card on `hub` now shows these threads. */
    readonly report: (
      hub: EnvironmentId,
      request: PushActivityRelayRequest,
    ) => Effect.Effect<ReadonlyArray<PushDeviceId>, PushActivityRelayError>;
  }
>()("onicode/peer/PushActivityRelay") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const versionPolicy = yield* ServerVersionPolicy.resolveVersionPolicy;

  const report: PushActivityRelay["Service"]["report"] = Effect.fn("PushActivityRelay.report")(
    function* (hub, request) {
      const fail = (reason: string) => new PushActivityRelayError({ environmentId: hub, reason });
      if (links.disabled !== undefined) return yield* fail(links.disabled);
      const peer = yield* links.resolve(hub).pipe(Effect.mapError((error) => fail(error.reason)));
      const api = yield* HttpApiClient.make(PeerLinkApi, {
        baseUrl: peer.url,
        transformClient: HttpClient.mapRequest(
          HttpClientRequest.setHeader(CLIENT_VERSION_HEADER, versionPolicy.serverVersion),
        ),
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      const result = yield* api.peerLink
        .pushActivity({ headers: { authorization: `Bearer ${peer.token}` }, payload: request })
        .pipe(
          Effect.timeout(PeerLinks.probeTimeout(peer.url)),
          Effect.mapError((error) => fail(error._tag)),
        );
      return result.covered;
    },
  );

  return PushActivityRelay.of({ report });
});

export const layer = Layer.effect(PushActivityRelay, make);
