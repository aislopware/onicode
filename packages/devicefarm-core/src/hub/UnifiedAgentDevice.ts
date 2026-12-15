import {
  AgentDeviceHeader,
  agentDeviceHealthCapabilities,
  CHECKED_RPC_CAPABILITY,
  JsonRpcErrorCode,
  MAX_RPC_BYTES,
  RPC_PROTOCOL_VERSION,
  rpcProtocolHeaderProblem,
} from "@onicode/devicefarm-contracts/agentDevice";
import { parseLeaseMode } from "@onicode/devicefarm-contracts/domain";
import {
  FarmBadRequest,
  FarmForbidden,
  FarmGone,
  FarmNotFound,
  FarmPayloadTooLarge,
  type FarmHttpError,
} from "@onicode/devicefarm-contracts/errors";
import type { LeaseRequest, LeaseView } from "@onicode/devicefarm-contracts/views";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AgentDeviceProxy, type ProxyFailure } from "./AgentDeviceProxy.ts";
import { AgentRegistry } from "./AgentRegistry.ts";
import { HubConfig } from "./HubConfig.ts";
import { agentDeviceToken, FarmAuth, timingSafeSha256Equal } from "./Identity.ts";
import { LeaseAllocator } from "./LeaseAllocator.ts";
import { LeaseLifecycle } from "./LeaseLifecycle.ts";
import { LeaseStore } from "./LeaseStore.ts";
import { mayUse } from "./Limits.ts";
import type { LeaseRow, Principal } from "./model.ts";
import { publicBaseUrl } from "./PublicUrl.ts";
import { peerOf } from "./RequestPeer.ts";
import { UnifiedSessions } from "./UnifiedSessions.ts";
import { isJsonObject, type JsonValue, sha256Hex, sortedJson } from "./util.ts";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const jsonResponse = (value: unknown, status = 200): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(sortedJson(value), {
    status,
    contentType: "application/json",
  });

const jsonRpcOk = (id: JsonValue, result: unknown): HttpServerResponse.HttpServerResponse =>
  jsonResponse({ jsonrpc: "2.0", id, result });

const jsonRpcErr = (
  id: JsonValue,
  code: number,
  message: string,
): HttpServerResponse.HttpServerResponse =>
  jsonResponse({ jsonrpc: "2.0", id, error: { code, message } });

const unifiedLeaseObject = (view: LeaseView) => ({
  leaseId: view.id,
  deviceId: view.device_id,
  deviceKey: view.device_id,
  platform: view.platform,
  deviceName: view.device_name,
  expiresAt: view.expires_at,
});

const nonEmptyTrimmed = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

const rpcSession = (params: Record<string, JsonValue>): string | undefined => {
  const direct = nonEmptyTrimmed(params.session);
  if (direct !== undefined) return direct;
  if (isJsonObject(params.flags)) return nonEmptyTrimmed(params.flags.session);
  return undefined;
};

const rpcLeaseId = (params: Record<string, JsonValue>): string | undefined =>
  nonEmptyTrimmed(params.leaseId) ?? nonEmptyTrimmed(params.lease_id);

const u32Field = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
    ? value
    : null;

const stringArrayField = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const defaultLeaseRequest = (): LeaseRequest => ({
  platform: null,
  kind: null,
  class: null,
  model: null,
  min_os: null,
  os: null,
  device: null,
  minutes: null,
  sticky: null,
  wait: null,
  purpose: null,
  agent_device: true,
  mode: null,
  except: [],
  baseline: null,
  image_tag: null,
  requires: [],
  ephemeral: false,
  run_id: null,
  label: null,
  lease_id: null,
  requester: null,
  exclude_devices: [],
});

const leaseRequestFromRpcParams = (params: Record<string, JsonValue>): LeaseRequest => {
  const strOpt = (first: string, second: string): string | null => {
    const raw = params[first] ?? params[second];
    return typeof raw === "string" ? raw : null;
  };
  const rawMode = strOpt("mode", "mode");
  const exclude = stringArrayField(params.excludeDevices);
  return {
    ...defaultLeaseRequest(),
    platform: strOpt("platform", "platform"),
    kind: strOpt("kind", "kind"),
    class: strOpt("class", "deviceClass"),
    model: strOpt("model", "model"),
    min_os: u32Field(params.minOs ?? params.min_os),
    os: strOpt("os", "runtime"),
    device: strOpt("device", "deviceId") ?? strOpt("udid", "serial"),
    minutes: u32Field(params.minutes ?? params.ttlMinutes),
    sticky: typeof params.sticky === "boolean" ? params.sticky : null,
    wait: u32Field(params.wait ?? params.waitSeconds),
    purpose: strOpt("purpose", "purpose"),
    agent_device: true,
    mode: rawMode === null ? null : (parseLeaseMode(rawMode) ?? null),
    except: stringArrayField(params.except),
    baseline: strOpt("baseline", "baseline"),
    image_tag: strOpt("imageTag", "image_tag"),
    requires: stringArrayField(params.requires),
    ephemeral: typeof params.ephemeral === "boolean" ? params.ephemeral : false,
    run_id: strOpt("runId", "run_id"),
    label: strOpt("label", "label"),
    lease_id: strOpt("leaseId", "lease_id"),
    requester: strOpt("requester", "requester"),
    exclude_devices: exclude.length > 0 ? exclude : stringArrayField(params.exclude_devices),
  };
};

const leaseRequestFromCommandFlags = (params: Record<string, JsonValue>): LeaseRequest => {
  const flags = isJsonObject(params.flags) ? params.flags : {};
  const fstr = (key: string): string | null =>
    typeof flags[key] === "string" ? (flags[key] as string) : null;
  const session = rpcSession(params);
  return {
    ...defaultLeaseRequest(),
    platform: fstr("platform"),
    device: fstr("udid") ?? fstr("serial") ?? fstr("device"),
    model: fstr("model"),
    os: fstr("os"),
    agent_device: true,
    purpose: session === undefined ? null : `agent-device:${session}`,
  };
};

const hintedLeaseId = (request: HttpServerRequest.HttpServerRequest): string | undefined => {
  const queryAt = request.url.indexOf("?");
  if (queryAt >= 0) {
    const query = new URLSearchParams(request.url.slice(queryAt + 1));
    const fromQuery =
      nonEmptyTrimmed(query.get("leaseId")) ?? nonEmptyTrimmed(query.get("lease_id"));
    if (fromQuery !== undefined) return fromQuery;
  }
  return (
    nonEmptyTrimmed(request.headers[AgentDeviceHeader.leaseId]) ??
    nonEmptyTrimmed(request.headers[AgentDeviceHeader.farmLeaseId])
  );
};

const readBodyCapped = Effect.fn("UnifiedAgentDevice.readBodyCapped")(function* (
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

/**
 * Handles the unified `/v1/agent-device[/*]` endpoint: health check, JSON-RPC lease management
 * (`allocate`, `heartbeat`, `release`), session-bound `command` auto-open/close, and proxied
 * upload/artifact transfers.
 */
export class UnifiedAgentDevice extends Context.Service<
  UnifiedAgentDevice,
  {
    readonly handle: (
      request: HttpServerRequest.HttpServerRequest,
      rest: string,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, FarmHttpError>;
  }
>()("@onicode/devicefarm-core/hub/UnifiedAgentDevice") {
  static readonly layer = Layer.effect(
    UnifiedAgentDevice,
    Effect.gen(function* () {
      const config = yield* HubConfig;
      const auth = yield* FarmAuth;
      const leases = yield* LeaseStore;
      const registry = yield* AgentRegistry;
      const allocator = yield* LeaseAllocator;
      const lifecycle = yield* LeaseLifecycle;
      const sessions = yield* UnifiedSessions;
      const proxy = yield* AgentDeviceProxy;

      const singleActiveAdLease = Effect.fn("UnifiedAgentDevice.singleActiveAdLease")(function* (
        principal: Principal,
      ) {
        const rows = yield* leases.activeAgentDeviceLeases(principal.name);
        return rows.length === 1 ? rows[0] : undefined;
      });

      const leaseForToken = Effect.fn("UnifiedAgentDevice.leaseForToken")(function* (
        sentToken: string,
        hint: string | undefined,
      ) {
        const sentHash = sha256Hex(sentToken);
        if (hint !== undefined) {
          const lease = yield* leases.get(hint);
          if (
            lease !== undefined &&
            lease.ended_at === null &&
            lease.agent_device_token !== null &&
            timingSafeSha256Equal(sha256Hex(lease.agent_device_token), sentHash)
          ) {
            return lease;
          }
          return undefined;
        }
        const rows = yield* leases.activeWithAgentDeviceToken;
        return rows.find(
          (row) =>
            row.agent_device_token !== null &&
            timingSafeSha256Equal(sha256Hex(row.agent_device_token), sentHash),
        );
      });

      const resolveRpcLease = Effect.fn("UnifiedAgentDevice.resolveRpcLease")(function* (
        principal: Principal,
        params: Record<string, JsonValue>,
      ) {
        const lid = rpcLeaseId(params);
        if (lid !== undefined) {
          const lease = yield* leases.get(lid);
          return lease !== undefined && lease.ended_at === null ? lease : undefined;
        }
        const session = rpcSession(params);
        if (session !== undefined) {
          const mapped = yield* sessions.get(principal.name, session);
          if (mapped !== undefined) {
            const lease = yield* leases.get(mapped);
            if (lease !== undefined && lease.ended_at === null) return lease;
          }
        }
        return yield* singleActiveAdLease(principal);
      });

      const resolveHttpLease = Effect.fn("UnifiedAgentDevice.resolveHttpLease")(function* (
        principal: Principal,
        request: HttpServerRequest.HttpServerRequest,
      ): Effect.fn.Return<LeaseRow, FarmNotFound | FarmGone | FarmForbidden | FarmBadRequest> {
        const lid = hintedLeaseId(request);
        if (lid !== undefined) {
          const lease = yield* leases.get(lid);
          if (lease === undefined) {
            return yield* new FarmNotFound({ error: "no such lease", code: "LEASE_NOT_FOUND" });
          }
          if (lease.ended_at !== null) {
            return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
          }
          if (!mayUse(lease, principal)) {
            return yield* new FarmForbidden({
              error: "lease belongs to another principal",
              code: "FORBIDDEN",
            });
          }
          return lease;
        }
        const session = nonEmptyTrimmed(request.headers[AgentDeviceHeader.session]);
        if (session !== undefined) {
          const mapped = yield* sessions.get(principal.name, session);
          if (mapped !== undefined) {
            const lease = yield* leases.get(mapped);
            if (lease !== undefined && lease.ended_at === null) return lease;
          }
        }
        const single = yield* singleActiveAdLease(principal);
        if (single !== undefined) return single;
        return yield* new FarmBadRequest({
          error: "specify leaseId query param or x-agent-device-lease-id / x-farm-lease-id header",
          code: "LEASE_AMBIGUOUS",
        });
      });

      const handleRpc = Effect.fn("UnifiedAgentDevice.handleRpc")(function* (
        principal: Principal,
        rest: string,
        request: HttpServerRequest.HttpServerRequest,
        publicBase: string | undefined,
      ): Effect.fn.Return<HttpServerResponse.HttpServerResponse, FarmHttpError> {
        if (rest === "rpc/checked") {
          const problem = rpcProtocolHeaderProblem(request.headers[AgentDeviceHeader.rpcProtocol]);
          if (problem !== undefined) {
            return yield* new FarmBadRequest({
              error: problem,
              code: "UNSUPPORTED_RPC_PROTOCOL",
            });
          }
        }
        const raw = yield* readBodyCapped(request, MAX_RPC_BYTES);
        const text = yield* Effect.try({
          try: () => utf8Decoder.decode(raw),
          catch: (error) =>
            new FarmBadRequest({
              error: `bad JSON-RPC: ${error instanceof Error ? error.message : String(error)}`,
              code: "BAD_JSON",
            }),
        });
        const parsed = yield* decodeJsonString(text).pipe(
          Effect.mapError(
            (error) =>
              new FarmBadRequest({
                error: `bad JSON-RPC: ${error.message}`,
                code: "BAD_JSON",
              }),
          ),
        );
        if (!isJsonObject(parsed)) {
          return yield* new FarmBadRequest({
            error: "bad JSON-RPC: expected object",
            code: "BAD_JSON",
          });
        }
        const rpcId: JsonValue = parsed.id ?? null;
        const method = parsed.method;
        if (typeof method !== "string") {
          return yield* new FarmBadRequest({ error: "missing JSON-RPC method", code: "BAD_JSON" });
        }
        const params: Record<string, JsonValue> = isJsonObject(parsed.params) ? parsed.params : {};

        switch (method) {
          case "agent_device.lease.allocate":
          case "agent-device.lease.allocate": {
            const leaseReq = leaseRequestFromRpcParams(params);
            const created = yield* Effect.result(allocator.createAndPrepare(principal, leaseReq));
            if (created._tag === "Failure") {
              return jsonRpcErr(rpcId, JsonRpcErrorCode.server, created.failure.error);
            }
            const lease = created.success;
            const session = rpcSession(params);
            if (session !== undefined) {
              yield* sessions.bind(principal.name, session, lease.id);
            }
            const view = yield* lifecycle.leaseView(lease, publicBase);
            return jsonRpcOk(rpcId, {
              ok: true,
              data: { lease: unifiedLeaseObject(view), reused: false },
              leaseId: view.id,
              deviceId: view.device_id,
              deviceKey: view.device_id,
              platform: view.platform,
              deviceName: view.device_name,
              expiresAt: view.expires_at,
              access: view.access,
            });
          }

          case "agent_device.lease.heartbeat":
          case "agent-device.lease.heartbeat": {
            const lease = yield* resolveRpcLease(principal, params);
            if (lease === undefined) {
              return jsonRpcErr(
                rpcId,
                JsonRpcErrorCode.noMatchingLease,
                "no matching active lease",
              );
            }
            const mins = u32Field(params.minutes);
            const renewed = yield* Effect.result(lifecycle.renewRow(principal, lease, mins));
            if (renewed._tag === "Failure") {
              return jsonRpcErr(rpcId, JsonRpcErrorCode.server, renewed.failure.error);
            }
            const view = yield* lifecycle.leaseView(renewed.success, publicBase);
            return jsonRpcOk(rpcId, {
              ok: true,
              data: { lease: unifiedLeaseObject(view), reused: true },
              leaseId: view.id,
              deviceId: view.device_id,
              deviceKey: view.device_id,
              platform: view.platform,
              expiresAt: view.expires_at,
            });
          }

          case "agent_device.lease.release":
          case "agent-device.lease.release": {
            const lease = yield* resolveRpcLease(principal, params);
            if (lease === undefined) {
              return jsonRpcErr(
                rpcId,
                JsonRpcErrorCode.noMatchingLease,
                "no matching active lease",
              );
            }
            if (!mayUse(lease, principal)) {
              return jsonRpcErr(
                rpcId,
                JsonRpcErrorCode.leaseOfAnotherPrincipal,
                "lease belongs to another principal",
              );
            }
            const stop = typeof params.stop === "boolean" ? params.stop : false;
            const reason = principal.name === lease.principal ? "released" : "revoked";
            const view = yield* lifecycle.leaseView(lease, publicBase);
            yield* lifecycle.endLease(lease, reason, principal, stop);
            return jsonRpcOk(rpcId, {
              ok: true,
              data: { lease: unifiedLeaseObject(view), reused: false, released: true },
              leaseId: lease.id,
              deviceId: lease.device_id,
            });
          }

          case "agent_device.command":
          case "agent-device.command": {
            const cmd = typeof params.command === "string" ? params.command : "";
            let lease = yield* resolveRpcLease(principal, params);
            if (lease === undefined) {
              if (cmd === "open") {
                const leaseReq = leaseRequestFromCommandFlags(params);
                lease = yield* allocator.createAndPrepare(principal, leaseReq);
                const session = rpcSession(params);
                if (session !== undefined) {
                  yield* sessions.bind(principal.name, session, lease.id);
                }
              } else {
                return jsonRpcErr(
                  rpcId,
                  JsonRpcErrorCode.noMatchingLease,
                  "no active lease bound to this session; allocate a lease or call `open` first",
                );
              }
            }
            if (!mayUse(lease, principal)) {
              return jsonRpcErr(
                rpcId,
                JsonRpcErrorCode.leaseOfAnotherPrincipal,
                "lease belongs to another principal",
              );
            }
            if (cmd === "close") {
              const queryAt = request.url.indexOf("?");
              const query = queryAt < 0 ? "" : request.url.slice(queryAt);
              const buffered = yield* proxy.forwardBuffered({
                lease,
                method: request.method,
                rest,
                query,
                headers: request.headers,
                body: raw,
                publicBase,
                mountPrefix: "/v1/agent-device",
              });
              yield* lifecycle.endLease(lease, "released", principal, false);
              const headers = { ...buffered.headers };
              delete headers["content-length"];
              return HttpServerResponse.uint8Array(buffered.body, {
                status: buffered.status,
                headers,
              });
            }
            return yield* proxy.forward({
              lease,
              rest,
              request,
              bodyOverride: raw,
              publicBase,
              mountPrefix: "/v1/agent-device",
            });
          }

          default:
            return jsonRpcErr(
              rpcId,
              JsonRpcErrorCode.methodNotFound,
              `method ${method} is not supported on /v1/agent-device`,
            );
        }
      });

      const handle = Effect.fn("UnifiedAgentDevice.handle")(function* (
        request: HttpServerRequest.HttpServerRequest,
        rest: string,
      ): Effect.fn.Return<HttpServerResponse.HttpServerResponse, FarmHttpError> {
        const peer = peerOf(request);
        const publicBase = publicBaseUrl(config, request.headers, peer.viaProxy);
        const isDirectTransfer = rest.startsWith("upload/direct/") || rest.startsWith("artifacts/");

        if (isDirectTransfer) {
          const tok = agentDeviceToken(request.headers);
          if (tok !== undefined) {
            const lease = yield* leaseForToken(tok, hintedLeaseId(request));
            if (lease !== undefined) {
              return yield* proxy.forward({
                lease,
                rest,
                request,
                publicBase,
                mountPrefix: "/v1/agent-device",
              });
            }
          }
        }

        const principal = yield* auth.fromRequestWithAdToken(request);
        yield* auth.requireNoHandover(principal);

        if (request.method === "GET" && (rest === "" || rest === "health")) {
          const adAgents = (yield* registry.agentStatuses).filter(
            (agent) => agent.capabilities.agent_device,
          );
          let capabilities: ReadonlyArray<string> = [CHECKED_RPC_CAPABILITY];
          if (adAgents.length > 0) {
            const sets = adAgents.map(
              (agent) => new Set(agentDeviceHealthCapabilities(agent.agent_device_version)),
            );
            const first = agentDeviceHealthCapabilities(adAgents[0]?.agent_device_version);
            capabilities = first.filter((cap) => sets.every((set) => set.has(cap)));
            if (capabilities.length === 0) capabilities = [CHECKED_RPC_CAPABILITY];
          }
          return jsonResponse({
            ok: true,
            service: "agent-device-proxy",
            version: config.version,
            rpcProtocolVersion: RPC_PROTOCOL_VERSION,
            capabilities,
          });
        }

        if (request.method === "POST" && (rest === "rpc" || rest === "rpc/checked")) {
          return yield* handleRpc(principal, rest, request, publicBase);
        }

        const lease = yield* resolveHttpLease(principal, request);
        const forwarded: HttpServerResponse.HttpServerResponse = yield* proxy.forward({
          lease,
          rest,
          request,
          publicBase,
          mountPrefix: "/v1/agent-device",
        }) as Effect.Effect<HttpServerResponse.HttpServerResponse, ProxyFailure>;
        return forwarded;
      });

      return UnifiedAgentDevice.of({ handle });
    }),
  );
}
