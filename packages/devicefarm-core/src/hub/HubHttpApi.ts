import {
  CurrentLeaseGrant,
  CurrentPrincipal,
  DeviceFarmApi,
  EVENTS_KEEP_ALIVE,
  IDEMPOTENCY_KEY_HEADER,
} from "@onicode/devicefarm-contracts/api";
import {
  FarmBadGateway,
  FarmBadRequest,
  FarmForbidden,
  FarmNotFound,
} from "@onicode/devicefarm-contracts/errors";
import { isPng } from "@onicode/devicefarm-contracts/serveSim";
import { HubSseEvent, OK } from "@onicode/devicefarm-contracts/views";
import * as Effect from "effect/Effect";
import * as Sse from "effect/encoding/Sse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AgentDeviceProxy } from "./AgentDeviceProxy.ts";
import { AgentRegistry } from "./AgentRegistry.ts";
import { Audit } from "./Audit.ts";
import { AuditShipper, exploreUrl } from "./AuditShipper.ts";
import { EventBus } from "./EventBus.ts";
import { HubConfig } from "./HubConfig.ts";
import { idempotencyKey } from "./Idempotency.ts";
import {
  FarmAuth,
  FarmLeaseAccessMiddlewareLayer,
  FarmPrincipalMiddlewareLayer,
} from "./Identity.ts";
import { LeaseAllocator } from "./LeaseAllocator.ts";
import { LeaseLifecycle } from "./LeaseLifecycle.ts";
import { LeaseStore } from "./LeaseStore.ts";
import { isHandover, limitsFor, mayUse, roleOf } from "./Limits.ts";
import { publicBaseUrl } from "./PublicUrl.ts";
import { peerOf } from "./RequestPeer.ts";
import { bucketFor, usage } from "./Stats.ts";
import { imageResponse, StreamRelays } from "./StreamRelays.ts";
import { eqIgnoreAsciiCase, nowSeconds } from "./util.ts";

const IdentityGroupLayer = HttpApiBuilder.group(DeviceFarmApi, "identity", (handlers) =>
  Effect.gen(function* () {
    const config = yield* HubConfig;
    return handlers
      .handle("whoami", () =>
        Effect.map(CurrentPrincipal, (p) => ({
          principal: p.name,
          kind: p.kind,
          display_name: p.displayName ?? null,
          node: p.nodeName ?? null,
          ip: p.ip,
          admin: p.admin,
          limits: limitsFor(config, p),
        })),
      )
      .handle("identity", () =>
        Effect.map(CurrentPrincipal, (p) => ({
          name: p.name,
          role: roleOf(p),
          principal: p.name,
          display_name: p.displayName ?? null,
          admin: p.admin,
          limits: limitsFor(config, p),
        })),
      );
  }),
);

const FleetGroupLayer = HttpApiBuilder.group(DeviceFarmApi, "fleet", (handlers) =>
  Effect.gen(function* () {
    const config = yield* HubConfig;
    const auth = yield* FarmAuth;
    const registry = yield* AgentRegistry;
    const allocator = yield* LeaseAllocator;
    const shipper = yield* AuditShipper;

    return handlers
      .handle("status", () =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          const agents = yield* registry.agentStatuses;
          const queue = yield* allocator.queueLen;
          const vlogs = config.victorialogs;
          const victorialogs =
            vlogs === undefined
              ? null
              : {
                  backlog: yield* shipper.backlog,
                  explore:
                    vlogs.grafana === undefined ? null : exploreUrl(vlogs.grafana, vlogs.app),
                };
          return { version: config.version, agents, queue, victorialogs };
        }),
      )
      .handle("catalog", () =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          return yield* registry.catalogView;
        }),
      )
      .handle("queue", () =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          return yield* allocator.queueView;
        }),
      )
      .handle("devices", () =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          return yield* registry.deviceViews;
        }),
      );
  }),
);

const encodeSseEvent = Schema.encodeSync(Schema.toCodecJson(HubSseEvent));
const sseTextEncoder = new TextEncoder();
const SSE_PREAMBLE = sseTextEncoder.encode(": ok\n\n");
const SSE_KEEPALIVE = sseTextEncoder.encode(": keepalive\n\n");

const EventsGroupLayer = HttpApiBuilder.group(DeviceFarmApi, "events", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* FarmAuth;
    const events = yield* EventBus;

    return handlers.handleRaw("events", () =>
      Effect.gen(function* () {
        const p = yield* CurrentPrincipal;
        yield* auth.requireNoHandover(p);
        const live = events.sse.pipe(
          Stream.map((ev) => {
            const encoded = encodeSseEvent(ev) as {
              readonly id?: string;
              readonly event: string;
              readonly data: string;
            };
            return sseTextEncoder.encode(
              Sse.encoder.write({
                _tag: "Event",
                id: encoded.id,
                event: encoded.event,
                data: encoded.data,
              }),
            );
          }),
        );
        const keepAlive = Stream.tick(EVENTS_KEEP_ALIVE).pipe(Stream.as(SSE_KEEPALIVE));
        const body = Stream.concat(
          Stream.make(SSE_PREAMBLE),
          Stream.merge(live, keepAlive, { haltStrategy: "left" }),
        );
        return HttpServerResponse.stream(body, {
          contentType: "text/event-stream",
          headers: { "cache-control": "no-cache" },
        });
      }),
    );
  }),
);

const MediaGroupLayer = HttpApiBuilder.group(DeviceFarmApi, "media", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* FarmAuth;
    const leases = yield* LeaseStore;
    const relays = yield* StreamRelays;
    const proxy = yield* AgentDeviceProxy;

    return handlers
      .handle("deviceScreenshot", ({ params }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          const active = yield* leases.activeForDevice(params.id);
          if (!p.admin && (active === undefined || !mayUse(active, p))) {
            return yield* new FarmForbidden({
              error: "lease the device first",
              code: "LEASE_REQUIRED",
            });
          }
          const direct = yield* Effect.result(relays.captureDeviceScreenshot(params.id));
          if (direct._tag === "Success") return imageResponse(direct.success);
          if (active !== undefined && active.agent_device_token !== null) {
            const fallback = yield* Effect.result(proxy.screenshotViaAgentDevice(active));
            if (fallback._tag === "Success") return imageResponse(fallback.success);
          }
          return yield* direct.failure;
        }),
      )
      .handle("leaseScreenshot", ({ query }) =>
        Effect.gen(function* () {
          const grant = yield* CurrentLeaseGrant;
          const lease = yield* leases.get(grant.leaseId);
          const wantPng = query.format !== undefined && eqIgnoreAsciiCase(query.format, "png");
          const direct = yield* Effect.result(relays.captureDeviceScreenshot(grant.deviceId));
          if (direct._tag === "Success") {
            if (!wantPng || isPng(direct.success)) return imageResponse(direct.success);
            if (lease !== undefined && lease.agent_device_token !== null) {
              const fallback = yield* Effect.result(proxy.screenshotViaAgentDevice(lease));
              if (fallback._tag === "Success" && isPng(fallback.success)) {
                return imageResponse(fallback.success);
              }
            }
            return yield* new FarmBadGateway({
              error: "device screenshot was not PNG; upgrade the device agent or omit format=png",
              code: "SCREENSHOT_NOT_PNG",
            });
          }
          if (lease !== undefined && lease.agent_device_token !== null) {
            const img = yield* proxy.screenshotViaAgentDevice(lease);
            if (wantPng && !isPng(img)) {
              return yield* new FarmBadGateway({
                error: "agent-device screenshot was not PNG",
                code: "SCREENSHOT_NOT_PNG",
              });
            }
            return imageResponse(img);
          }
          return yield* direct.failure;
        }),
      )
      .handle("leaseLogs", ({ query }) =>
        Effect.gen(function* () {
          const grant = yield* CurrentLeaseGrant;
          const lease = yield* leases.get(grant.leaseId);
          if (lease === undefined) {
            return yield* new FarmBadGateway({
              error: "lease vanished",
              code: "LOGS_FAILED",
            });
          }
          const lines = Math.min(Math.max(query.lines ?? 200, 1), 10_000);
          const trimmed = query.filter?.trim();
          const filter = trimmed === undefined || trimmed === "" ? undefined : trimmed;
          const text = yield* relays.captureLeaseLogs(lease, lines, filter);
          return HttpServerResponse.text(text, {
            contentType: "text/plain; charset=utf-8",
            headers: { "cache-control": "no-store" },
          });
        }),
      );
  }),
);

const AdminGroupLayer = HttpApiBuilder.group(DeviceFarmApi, "admin", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* FarmAuth;
    const registry = yield* AgentRegistry;

    return handlers
      .handle("disableDevice", ({ params, payload }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireAdmin(p);
          const found = yield* registry.setDeviceDisabled(
            params.id,
            true,
            payload?.note ?? null,
            p,
          );
          if (!found) {
            return yield* new FarmNotFound({ error: "no such device", code: "DEVICE_NOT_FOUND" });
          }
          return OK;
        }),
      )
      .handle("enableDevice", ({ params }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireAdmin(p);
          const found = yield* registry.setDeviceDisabled(params.id, false, null, p);
          if (!found) {
            return yield* new FarmNotFound({ error: "no such device", code: "DEVICE_NOT_FOUND" });
          }
          return OK;
        }),
      )
      .handle("drainAgent", ({ params, payload }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireAdmin(p);
          const found = yield* registry.drainAgent(params.id, payload?.note ?? null, p);
          if (!found) {
            return yield* new FarmNotFound({ error: "no such agent", code: "AGENT_NOT_FOUND" });
          }
        }),
      )
      .handle("undrainAgent", ({ params }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireAdmin(p);
          const found = yield* registry.undrainAgent(params.id, p);
          if (!found) {
            return yield* new FarmNotFound({ error: "no such agent", code: "AGENT_NOT_FOUND" });
          }
        }),
      );
  }),
);

const LeasesGroupLayer = HttpApiBuilder.group(DeviceFarmApi, "leases", (handlers) =>
  Effect.gen(function* () {
    const config = yield* HubConfig;
    const auth = yield* FarmAuth;
    const leases = yield* LeaseStore;
    const allocator = yield* LeaseAllocator;
    const lifecycle = yield* LeaseLifecycle;

    return handlers
      .handle("listLeases", ({ query, request }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          const now = yield* nowSeconds;
          const limit = Math.min(Math.max(query.limit ?? 100, 1), 5000);
          const rows = yield* leases.list(
            {
              all: query.all ?? false,
              limit,
              from: query.from ?? null,
              to: query.to ?? null,
              principal: query.principal ?? null,
              device: query.device ?? null,
            },
            p.name,
            now,
          );
          const base = publicBaseUrl(config, request.headers, peerOf(request).viaProxy);
          return yield* Effect.forEach(rows, (row) =>
            lifecycle.leaseView(row, mayUse(row, p) ? base : undefined),
          );
        }),
      )
      .handle("createLease", ({ headers, payload, request }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          const base = publicBaseUrl(config, request.headers, peerOf(request).viaProxy);
          const idem = idempotencyKey(p.name, headers[IDEMPOTENCY_KEY_HEADER]);
          const lease = yield* allocator.createLease(p, payload, idem);
          return yield* lifecycle.leaseView(lease, base);
        }),
      )
      .handle("releaseRun", ({ query }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          const runId = query.run?.trim();
          if (runId === undefined || runId === "") {
            return yield* new FarmBadRequest({
              error: "missing run query parameter",
              code: "INVALID_REQUEST",
            });
          }
          return yield* allocator.releaseRun(p, runId, query.stop ?? false);
        }),
      )
      .handle("getLease", ({ params, request }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          const lease = yield* leases.get(params.id);
          if (lease === undefined) {
            return yield* new FarmNotFound({ error: "no such lease", code: "LEASE_NOT_FOUND" });
          }
          const handover = isHandover(p);
          if (handover && !mayUse(lease, p)) {
            return yield* new FarmForbidden({
              error: "handover token may only inspect its own lease",
              code: "HANDOVER_RESTRICTED",
            });
          }
          const base = mayUse(lease, p)
            ? publicBaseUrl(config, request.headers, peerOf(request).viaProxy)
            : undefined;
          const view = yield* lifecycle.leaseView(lease, base);
          if (handover && view.access !== null) {
            return { ...view, access: { ...view.access, agent_device_token: null } };
          }
          return view;
        }),
      )
      .handle("releaseLease", ({ params, query }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          yield* lifecycle.release(p, params.id, query.stop ?? false);
          return OK;
        }),
      )
      .handle("renewLease", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          const base = publicBaseUrl(config, request.headers, peerOf(request).viaProxy);
          return yield* lifecycle.renew(p, params.id, payload?.minutes, base);
        }),
      )
      .handle("handoverLease", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          const base = publicBaseUrl(config, request.headers, peerOf(request).viaProxy);
          return yield* lifecycle.handover(p, params.id, payload?.minutes, base);
        }),
      );
  }),
);

const AuditGroupLayer = HttpApiBuilder.group(DeviceFarmApi, "audit", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* FarmAuth;
    const audit = yield* Audit;
    const leases = yield* LeaseStore;
    const registry = yield* AgentRegistry;

    return handlers
      .handle("audit", ({ query }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          return yield* audit.list(query);
        }),
      )
      .handle("usage", ({ query }) =>
        Effect.gen(function* () {
          const p = yield* CurrentPrincipal;
          yield* auth.requireNoHandover(p);
          const now = yield* nowSeconds;
          const to = query.to ?? now + 1;
          const from = query.from ?? now - 7 * 86400;
          if (from >= to || to - from > 400 * 86400) {
            return yield* new FarmBadRequest({
              error: "need from < to, at most 400 days apart",
              code: "INVALID_RANGE",
            });
          }
          const bucket = bucketFor(from, to, query.bucket);
          const spans = yield* leases.usageSpans(from, to, now);
          const platforms = yield* registry.devicePlatforms;
          return usage(spans, platforms, from, to, bucket, now);
        }),
      );
  }),
);

/** Registers all typed `DeviceFarmApi` endpoints onto `HttpRouter`. */
export const HubHttpApiLayer = HttpApiBuilder.layer(DeviceFarmApi).pipe(
  Layer.provide(
    Layer.mergeAll(
      IdentityGroupLayer,
      FleetGroupLayer,
      EventsGroupLayer,
      MediaGroupLayer,
      AdminGroupLayer,
      LeasesGroupLayer,
      AuditGroupLayer,
    ).pipe(
      Layer.provide(Layer.mergeAll(FarmPrincipalMiddlewareLayer, FarmLeaseAccessMiddlewareLayer)),
    ),
  ),
);
