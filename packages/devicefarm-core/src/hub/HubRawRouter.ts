import {
  agentDeviceHealthCapabilities,
  RPC_PROTOCOL_VERSION,
} from "@onicode/devicefarm-contracts/agentDevice";
import {
  FarmBadRequest,
  FarmGone,
  FarmNotFound,
  FarmPayloadTooLarge,
} from "@onicode/devicefarm-contracts/errors";
import { iosDiagContentType, IosDiagOpJson } from "@onicode/devicefarm-contracts/iosDiag";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AgentDeviceProxy } from "./AgentDeviceProxy.ts";
import { AgentRegistry } from "./AgentRegistry.ts";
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
const IOS_DIAG_REQUEST_MAX_BYTES = 64 << 10;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const decodeIosDiagOpJson = Schema.decodeEffect(IosDiagOpJson);

const readBodyCapped = Effect.fn("HubRawRouter.readBodyCapped")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.fn.Return<Uint8Array, FarmPayloadTooLarge | FarmBadRequest> {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  const typedStream = Stream.mapError(
    request.stream,
    (error) =>
      new FarmBadRequest({
        error: `failed to read request body: ${String(error)}`,
        code: "INVALID_REQUEST",
      }),
  );
  yield* Stream.runForEach(typedStream, (chunk) =>
    Effect.sync(() => {
      total += chunk.byteLength;
      if (total <= maxBytes) chunks.push(chunk);
      return total;
    }).pipe(
      Effect.filterOrFail(
        (size) => size <= maxBytes,
        () =>
          new FarmPayloadTooLarge({
            error: `request body exceeds ${maxBytes} bytes`,
            code: "BODY_TOO_LARGE",
          }),
      ),
      Effect.asVoid,
    ),
  );
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
});

const makePerLeaseAgentDeviceHandler =
  (deps: {
    readonly config: HubConfig["Service"];
    readonly leases: LeaseStore["Service"];
    readonly registry: AgentRegistry["Service"];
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
        const agentId = yield* deps.registry.agentForDevice(lease.device_id);
        const agentInfo =
          agentId === undefined ? undefined : yield* deps.registry.getAgentInfo(agentId);
        return HttpServerResponse.text(
          sortedJson({
            ok: true,
            service: "agent-device-proxy",
            rpcProtocolVersion: RPC_PROTOCOL_VERSION,
            capabilities: agentDeviceHealthCapabilities(agentInfo?.agentDeviceVersion),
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
    const registry = yield* AgentRegistry;
    const auth = yield* FarmAuth;
    const proxy = yield* AgentDeviceProxy;
    const relays = yield* StreamRelays;
    const unified = yield* UnifiedAgentDevice;
    const session = yield* AgentSession;
    const broker = yield* StreamBroker;
    const handlePerLeaseAgentDevice = makePerLeaseAgentDeviceHandler({
      config,
      leases,
      registry,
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

    yield* router.add("POST", "/v1/leases/:id/ios/diag", (request) =>
      Effect.gen(function* () {
        const params = yield* HttpRouter.params;
        const { lease } = yield* auth.leaseAccess(request, params.id ?? "");
        const platforms = yield* registry.devicePlatforms;
        const platform = platforms.get(lease.device_id);
        if (platform !== undefined && platform !== "ios") {
          return yield* new FarmBadRequest({
            error: `iOS diagnostics are only available for iOS leases (got ${platform})`,
            code: "IOS_ONLY",
          });
        }
        const raw = yield* readBodyCapped(request, IOS_DIAG_REQUEST_MAX_BYTES);
        const text = yield* Effect.try({
          try: () => utf8Decoder.decode(raw),
          catch: (error) =>
            new FarmBadRequest({
              error: `bad iOS diagnostic JSON: ${error instanceof Error ? error.message : String(error)}`,
              code: "INVALID_IOS_DIAG_OP",
            }),
        });
        const op = yield* decodeIosDiagOpJson(text).pipe(
          Effect.mapError(
            (error) =>
              new FarmBadRequest({
                error: `invalid iOS diagnostic op: ${error.message}`,
                code: "INVALID_IOS_DIAG_OP",
              }),
          ),
        );
        const bytes = yield* relays.runIosDiag(lease, op);
        return HttpServerResponse.uint8Array(bytes, {
          contentType: iosDiagContentType(op),
          headers: { "cache-control": "no-store" },
        });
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
