import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";

import { AgentDeviceHeader } from "./agentDevice.ts";
import {
  FarmBadGateway,
  FarmBadRequest,
  FarmConflict,
  FarmForbidden,
  FarmGatewayTimeout,
  FarmGone,
  FarmInternalError,
  FarmLimitReached,
  FarmNoneFree,
  FarmNotFound,
  FarmUnauthorized,
} from "./errors.ts";
import { I64, nullable, U32 } from "./serde.ts";
import {
  AuditEntry,
  CatalogView,
  DeviceView,
  HandoverResponse,
  HubSseEvent,
  IdentityView,
  LeaseRequest,
  LeaseView,
  OkResponse,
  QueueView,
  ReleaseRunResponse,
  StatusView,
  Usage,
  WhoAmI,
} from "./views.ts";

export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";
export const EVENTS_KEEP_ALIVE = Duration.seconds(15);

export const PrincipalKind = Schema.Literals(["user", "tagged", "token", "local"]);
export type PrincipalKind = typeof PrincipalKind.Type;

export interface FarmPrincipal {
  /** E.g. `alice@example.com`, `node:ci-runner-3`, `token:ci`, `local`. */
  readonly name: string;
  readonly kind: PrincipalKind;
  readonly displayName?: string;
  readonly nodeId?: string;
  readonly nodeName?: string;
  readonly tags: ReadonlyArray<string>;
  readonly ip: string;
  readonly admin: boolean;
  readonly role?: string;
  readonly maxLeasesOverride?: number;
  readonly maxMinutesOverride?: number;
  /** Set when the caller authenticated with a single-lease handover token. */
  readonly handoverLeaseId?: string;
}

export class CurrentPrincipal extends Context.Service<CurrentPrincipal, FarmPrincipal>()(
  "@onicode/devicefarm-contracts/api/CurrentPrincipal",
) {}

export interface FarmLeaseGrant {
  readonly leaseId: string;
  readonly deviceId: string;
  readonly holder: string;
  readonly agentDeviceEnabled: boolean;
  /** Absent when the caller presented the lease's own agent-device token. */
  readonly principal?: FarmPrincipal;
}

export class CurrentLeaseGrant extends Context.Service<CurrentLeaseGrant, FarmLeaseGrant>()(
  "@onicode/devicefarm-contracts/api/CurrentLeaseGrant",
) {}

/** Resolves the caller from the bearer token or tailnet peer; handlers check handover and admin. */
export class FarmPrincipalMiddleware extends HttpApiMiddleware.Service<
  FarmPrincipalMiddleware,
  { provides: CurrentPrincipal }
>()("@onicode/devicefarm-contracts/api/FarmPrincipalMiddleware", {
  error: [FarmUnauthorized, FarmForbidden],
}) {}

/** Authorizes `:id` by its agent-device token or a principal allowed to use the lease. */
export class FarmLeaseAccessMiddleware extends HttpApiMiddleware.Service<
  FarmLeaseAccessMiddleware,
  { provides: CurrentLeaseGrant }
>()("@onicode/devicefarm-contracts/api/FarmLeaseAccessMiddleware", {
  error: [FarmNotFound, FarmGone, FarmUnauthorized, FarmForbidden],
}) {}

const IdParams = { id: Schema.String };

export const NoteBody = Schema.Struct({ note: nullable(Schema.String) });
export type NoteBody = typeof NoteBody.Type;

export const MinutesBody = Schema.Struct({ minutes: nullable(U32) });
export type MinutesBody = typeof MinutesBody.Type;

export const PngImage = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "image/png" }),
);
export const JpegImage = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "image/jpeg" }),
);
export const LeaseLogs = Schema.String.pipe(HttpApiSchema.asText());

export const ListLeasesQuery = {
  all: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(I64),
  from: Schema.optionalKey(I64),
  to: Schema.optionalKey(I64),
  principal: Schema.optionalKey(Schema.String),
  device: Schema.optionalKey(Schema.String),
};

export const AuditQuery = {
  limit: Schema.optionalKey(I64),
  principal: Schema.optionalKey(Schema.String),
  device: Schema.optionalKey(Schema.String),
  lease: Schema.optionalKey(Schema.String),
  /** Prefix, e.g. `lease.` or `adb.denied`. */
  action: Schema.optionalKey(Schema.String),
  /** Entries older than this id. */
  before: Schema.optionalKey(I64),
  from: Schema.optionalKey(I64),
  to: Schema.optionalKey(I64),
  /** Substring of principal, device, lease, address or detail. */
  q: Schema.optionalKey(Schema.String),
};

export class FarmIdentityApi extends HttpApiGroup.make("identity")
  .add(HttpApiEndpoint.get("whoami", "/v1/whoami", { success: WhoAmI }))
  .add(HttpApiEndpoint.get("identity", "/v1/identity", { success: IdentityView }))
  .middleware(FarmPrincipalMiddleware) {}

export class FarmFleetApi extends HttpApiGroup.make("fleet")
  .add(HttpApiEndpoint.get("status", "/v1/status", { success: StatusView, error: FarmForbidden }))
  .add(
    HttpApiEndpoint.get("catalog", "/v1/catalog", { success: CatalogView, error: FarmForbidden }),
  )
  .add(HttpApiEndpoint.get("queue", "/v1/queue", { success: QueueView, error: FarmForbidden }))
  .add(
    HttpApiEndpoint.get("devices", "/v1/devices", {
      success: Schema.Array(DeviceView),
      error: [FarmForbidden, FarmInternalError],
    }),
  )
  .middleware(FarmPrincipalMiddleware) {}

export class FarmEventsApi extends HttpApiGroup.make("events")
  .add(
    HttpApiEndpoint.get("events", "/v1/events", {
      success: HttpApiSchema.StreamSse({ events: HubSseEvent, keepAlive: EVENTS_KEEP_ALIVE }),
      error: FarmForbidden,
    }),
  )
  .middleware(FarmPrincipalMiddleware) {}

export class FarmMediaApi extends HttpApiGroup.make("media")
  .add(
    HttpApiEndpoint.get("deviceScreenshot", "/v1/devices/:id/screenshot", {
      params: IdParams,
      success: [PngImage, JpegImage],
      error: [FarmForbidden, FarmBadGateway, FarmGatewayTimeout, FarmInternalError],
    }).middleware(FarmPrincipalMiddleware),
  )
  .add(
    HttpApiEndpoint.get("leaseScreenshot", "/v1/leases/:id/screenshot", {
      params: IdParams,
      query: {
        format: Schema.optionalKey(Schema.String),
        token: Schema.optionalKey(Schema.String),
      },
      success: [PngImage, JpegImage],
      error: [FarmBadGateway, FarmGatewayTimeout, FarmInternalError],
    }).middleware(FarmLeaseAccessMiddleware),
  )
  .add(
    HttpApiEndpoint.get("leaseLogs", "/v1/leases/:id/logs", {
      params: IdParams,
      query: {
        lines: Schema.optionalKey(U32),
        filter: Schema.optionalKey(Schema.String),
        token: Schema.optionalKey(Schema.String),
      },
      success: LeaseLogs,
      error: [FarmBadGateway, FarmGatewayTimeout],
    }).middleware(FarmLeaseAccessMiddleware),
  )
  .annotate(HttpApi.RedactedNames, { query: ["token"], headers: [AgentDeviceHeader.token] }) {}

export class FarmAdminApi extends HttpApiGroup.make("admin")
  .add(
    HttpApiEndpoint.post("disableDevice", "/v1/devices/:id/disable", {
      params: IdParams,
      payload: [NoteBody, Schema.Null],
      success: OkResponse,
      error: [FarmForbidden, FarmNotFound, FarmInternalError],
    }),
  )
  .add(
    HttpApiEndpoint.post("enableDevice", "/v1/devices/:id/enable", {
      params: IdParams,
      success: OkResponse,
      error: [FarmForbidden, FarmNotFound, FarmInternalError],
    }),
  )
  .add(
    HttpApiEndpoint.post("drainAgent", "/v1/agents/:id/drain", {
      params: IdParams,
      payload: [NoteBody, Schema.Null],
      success: HttpApiSchema.NoContent,
      error: [FarmForbidden, FarmNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("undrainAgent", "/v1/agents/:id/undrain", {
      params: IdParams,
      success: HttpApiSchema.NoContent,
      error: [FarmForbidden, FarmNotFound],
    }),
  )
  .middleware(FarmPrincipalMiddleware) {}

export class FarmLeasesApi extends HttpApiGroup.make("leases")
  .add(
    HttpApiEndpoint.get("listLeases", "/v1/leases", {
      query: ListLeasesQuery,
      success: Schema.Array(LeaseView),
      error: [FarmForbidden, FarmInternalError],
    }),
  )
  .add(
    HttpApiEndpoint.post("createLease", "/v1/leases", {
      headers: { [IDEMPOTENCY_KEY_HEADER]: Schema.optionalKey(Schema.String) },
      payload: LeaseRequest,
      success: LeaseView,
      error: [
        FarmBadRequest,
        FarmForbidden,
        FarmConflict,
        FarmLimitReached,
        FarmNoneFree,
        FarmBadGateway,
        FarmInternalError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.delete("releaseRun", "/v1/leases", {
      query: {
        run: Schema.optionalKey(Schema.String),
        stop: Schema.optionalKey(Schema.Boolean),
      },
      success: ReleaseRunResponse,
      error: [FarmBadRequest, FarmForbidden, FarmInternalError],
    }),
  )
  .add(
    HttpApiEndpoint.get("getLease", "/v1/leases/:id", {
      params: IdParams,
      success: LeaseView,
      error: [FarmNotFound, FarmForbidden],
    }),
  )
  .add(
    HttpApiEndpoint.delete("releaseLease", "/v1/leases/:id", {
      params: IdParams,
      query: { stop: Schema.optionalKey(Schema.Boolean) },
      success: OkResponse,
      error: [FarmNotFound, FarmForbidden, FarmInternalError],
    }),
  )
  .add(
    HttpApiEndpoint.post("renewLease", "/v1/leases/:id/renew", {
      params: IdParams,
      payload: [MinutesBody, Schema.Null],
      success: LeaseView,
      error: [FarmNotFound, FarmGone, FarmForbidden, FarmInternalError],
    }),
  )
  .add(
    HttpApiEndpoint.post("handoverLease", "/v1/leases/:id/handover", {
      params: IdParams,
      payload: [MinutesBody, Schema.Null],
      success: HandoverResponse,
      error: [FarmNotFound, FarmGone, FarmForbidden, FarmInternalError],
    }),
  )
  .middleware(FarmPrincipalMiddleware) {}

export class FarmAuditApi extends HttpApiGroup.make("audit")
  .add(
    HttpApiEndpoint.get("audit", "/v1/audit", {
      query: AuditQuery,
      success: Schema.Array(AuditEntry),
      error: [FarmForbidden, FarmInternalError],
    }),
  )
  .add(
    HttpApiEndpoint.get("usage", "/v1/stats/usage", {
      query: {
        from: Schema.optionalKey(I64),
        to: Schema.optionalKey(I64),
        bucket: Schema.optionalKey(I64),
      },
      success: Usage,
      error: [FarmBadRequest, FarmForbidden, FarmInternalError],
    }),
  )
  .middleware(FarmPrincipalMiddleware) {}

export class DeviceFarmApi extends HttpApi.make("devicefarm")
  .add(FarmIdentityApi)
  .add(FarmFleetApi)
  .add(FarmEventsApi)
  .add(FarmMediaApi)
  .add(FarmAdminApi)
  .add(FarmLeasesApi)
  .add(FarmAuditApi) {}
