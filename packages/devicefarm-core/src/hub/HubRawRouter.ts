import {
  CHECKED_RPC_CAPABILITY,
  RPC_PROTOCOL_VERSION,
} from "@onicode/devicefarm-contracts/agentDevice";
import { FarmBadRequest, FarmGone, FarmNotFound } from "@onicode/devicefarm-contracts/errors";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { AgentDeviceProxy } from "./AgentDeviceProxy.ts";
import { AgentSession } from "./AgentSession.ts";
import { notFoundResponse } from "./ErrorEnvelope.ts";
import { HubConfig } from "./HubConfig.ts";
import { FarmAuth } from "./Identity.ts";
import { LeaseStore } from "./LeaseStore.ts";
import { publicBaseUrl } from "./PublicUrl.ts";
import { downloadResponse, scriptResponse } from "./Releases.ts";
import { peerOf } from "./RequestPeer.ts";
import { StreamBroker } from "./StreamBroker.ts";
import { StreamRelays } from "./StreamRelays.ts";
import { UnifiedAgentDevice } from "./UnifiedAgentDevice.ts";
import { sortedJson } from "./util.ts";
import { withRawWs } from "./WsConn.ts";

const INPUT_WS_MAX_BYTES = 4 << 20;
const AGENT_CONTROL_MAX_BYTES = 16 << 20;
const AGENT_STREAM_MAX_BYTES = 64 << 20;

const makePerLeaseAgentDeviceHandler =
  (deps: {
    readonly config: HubConfig["Service"];
    readonly leases: LeaseStore["Service"];
    readonly auth: FarmAuth["Service"];
    readonly proxy: AgentDeviceProxy["Service"];
  }) =>
  (request: HttpServerRequest.HttpServerRequest, leaseId: string, rest: string) =>
    Effect.gen(function* () {
      if (request.method === "GET" && rest === "health") {
        const lease = yield* deps.leases.get(leaseId);
        if (lease === undefined) {
          return yield* new FarmNotFound({ error: "no such lease", code: "LEASE_NOT_FOUND" });
        }
        if (lease.ended_at !== null) {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        if (lease.agent_device_token === null) {
          return yield* new FarmBadRequest({
            error: "lease was not created with agent_device enabled",
            code: "AGENT_DEVICE_DISABLED",
          });
        }
        return HttpServerResponse.text(
          sortedJson({
            ok: true,
            service: "agent-device-proxy",
            rpcProtocolVersion: RPC_PROTOCOL_VERSION,
            capabilities: [CHECKED_RPC_CAPABILITY],
          }),
          { status: 200, contentType: "application/json" },
        );
      }

      const lease = yield* deps.auth.leaseProxy(request, leaseId);
      const peer = peerOf(request);
      const base = publicBaseUrl(deps.config, request.headers, peer.viaProxy);
      return yield* deps.proxy.forward({
        lease,
        rest,
        request,
        publicBase: base,
        mountPrefix: `/v1/leases/${leaseId}/agent-device`,
      });
    });

/** Registers all non-HttpApi routes (healthz, releases, streaming, proxy, WebSockets) on `HttpRouter`. */
export const HubRawRouterLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const config = yield* HubConfig;
    const leases = yield* LeaseStore;
    const auth = yield* FarmAuth;
    const proxy = yield* AgentDeviceProxy;
    const relays = yield* StreamRelays;
    const unified = yield* UnifiedAgentDevice;
    const session = yield* AgentSession;
    const broker = yield* StreamBroker;
    const handlePerLeaseAgentDevice = makePerLeaseAgentDeviceHandler({
      config,
      leases,
      auth,
      proxy,
    });

    yield* router.add("GET", "/healthz", HttpServerResponse.text("ok"));

    yield* router.add("GET", "/install.sh", (request) =>
      Effect.succeed(scriptResponse(config.publicUrl, request.headers.host)),
    );

    yield* router.add("GET", "/dl/:file", () =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        return yield* downloadResponse(config.releases, params.file ?? "");
      }),
    );

    yield* router.add("GET", "/v1/leases/:id/stream", (request) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const { lease } = yield* auth.leaseAccess(request, params.id ?? "");
        return yield* relays.serveAvccStream(lease);
      }),
    );

    yield* router.add("GET", "/v1/leases/:id/stream.mjpeg", (request) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const { lease } = yield* auth.leaseAccess(request, params.id ?? "");
        return yield* relays.serveMjpegStream(lease);
      }),
    );

    yield* router.add("GET", "/v1/leases/:id/input", (request) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const { lease } = yield* auth.leaseAccess(request, params.id ?? "");
        yield* withRawWs(request, { maxMessageBytes: INPUT_WS_MAX_BYTES }, (conn) =>
          relays.bridgeInputWs(lease, conn),
        ).pipe(Effect.catchTags({ WsClosed: () => Effect.void }));
        return HttpServerResponse.empty({ status: 101 });
      }),
    );

    yield* router.add("*", "/v1/leases/:id/agent-device", (request) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        return yield* handlePerLeaseAgentDevice(request, params.id ?? "", "");
      }),
    );

    yield* router.add("*", "/v1/leases/:id/agent-device/*", (request) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const rest = params["*"] ?? "";
        if (rest === "") return notFoundResponse();
        return yield* handlePerLeaseAgentDevice(request, params.id ?? "", rest);
      }),
    );

    yield* router.add("*", "/v1/agent-device", (request) => unified.handle(request, ""));

    yield* router.add("*", "/v1/agent-device/*", (request) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const rest = params["*"] ?? "";
        if (rest === "") return notFoundResponse();
        return yield* unified.handle(request, rest);
      }),
    );

    yield* router.add("GET", "/agent/connect", (request) =>
      Effect.gen(function* () {
        const agentId = yield* auth.requireAgent(request);
        yield* withRawWs(request, { maxMessageBytes: AGENT_CONTROL_MAX_BYTES }, (conn) =>
          session.run(agentId, conn),
        ).pipe(Effect.catchTags({ WsClosed: () => Effect.void }));
        return HttpServerResponse.empty({ status: 101 });
      }),
    );

    yield* router.add("GET", "/agent/stream/:id", (request) =>
      Effect.gen(function* () {
        const agentId = yield* auth.requireAgent(request);
        const params = yield* HttpRouter.params;
        const streamId = params.id ?? "";
        yield* broker.verifyStreamOwner(streamId, agentId);
        yield* withRawWs(request, { maxMessageBytes: AGENT_STREAM_MAX_BYTES }, (conn) =>
          Effect.gen(function* () {
            const delivered = yield* broker.deliverStream(streamId, agentId, conn);
            if (delivered) {
              yield* Deferred.await(conn.closed);
            }
          }),
        ).pipe(Effect.catchTags({ WsClosed: () => Effect.void }));
        return HttpServerResponse.empty({ status: 101 });
      }),
    );
  }),
);
