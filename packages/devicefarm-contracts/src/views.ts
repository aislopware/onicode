import * as Schema from "effect/Schema";

import {
  CatalogPlatform,
  CatalogTemplate,
  capabilitiesField,
  DeviceInfo,
  LeaseMode,
  Platform,
} from "./domain.ts";
import {
  defaulted,
  I64,
  nullable,
  skipNone,
  U16,
  U32,
  U64,
  Usize,
  vecDefault,
  vecSkipEmpty,
} from "./serde.ts";

export const DeviceView = Schema.Struct({
  ...DeviceInfo.fields,
  agent: Schema.String,
  online: Schema.Boolean,
  disabled: Schema.Boolean,
  adb_port: nullable(U16),
  leased_by: nullable(Schema.String),
  lease_id: nullable(Schema.String),
  lease_expires_at: nullable(I64),
  lease_created_at: nullable(I64),
  lease_purpose: nullable(Schema.String),
  agent_device_version: skipNone(Schema.String),
});
export type DeviceView = typeof DeviceView.Type;

export const CatalogView = Schema.Struct({
  platforms: vecDefault(CatalogPlatform),
  templates: vecDefault(CatalogTemplate),
});
export type CatalogView = typeof CatalogView.Type;

export const LeaseRequest = Schema.Struct({
  platform: nullable(Schema.String),
  kind: nullable(Schema.String),
  class: nullable(Schema.String),
  model: nullable(Schema.String),
  min_os: nullable(U32),
  os: nullable(Schema.String),
  device: nullable(Schema.String),
  minutes: nullable(U32),
  sticky: nullable(Schema.Boolean),
  wait: nullable(U32),
  purpose: nullable(Schema.String),
  agent_device: defaulted(Schema.Boolean, false),
  mode: nullable(LeaseMode),
  except: vecDefault(Schema.String),
  baseline: nullable(Schema.String),
  image_tag: nullable(Schema.String),
  requires: vecDefault(Schema.String),
  ephemeral: defaulted(Schema.Boolean, false),
  run_id: nullable(Schema.String),
  label: nullable(Schema.String),
  lease_id: nullable(Schema.String),
  requester: nullable(Schema.String),
  exclude_devices: vecSkipEmpty(Schema.String),
});
export type LeaseRequest = typeof LeaseRequest.Type;

export const Access = Schema.Struct({
  adb: nullable(Schema.String),
  agent_device_url: nullable(Schema.String),
  agent_device_token: nullable(Schema.String),
  device_selector: nullable(Schema.String),
  stream_url: skipNone(Schema.String),
  mjpeg_url: skipNone(Schema.String),
  input_ws_url: skipNone(Schema.String),
  screenshot_url: skipNone(Schema.String),
});
export type Access = typeof Access.Type;

export const LeaseView = Schema.Struct({
  id: Schema.String,
  device_id: Schema.String,
  platform: Platform,
  device_name: Schema.String,
  principal: Schema.String,
  purpose: nullable(Schema.String),
  run_id: skipNone(Schema.String),
  label: skipNone(Schema.String),
  created_at: I64,
  expires_at: I64,
  ended_at: nullable(I64),
  end_reason: nullable(Schema.String),
  sticky_hit: Schema.Boolean,
  access: nullable(Access),
});
export type LeaseView = typeof LeaseView.Type;

export const AuditEntry = Schema.Struct({
  id: I64,
  ts: I64,
  principal: Schema.String,
  node: nullable(Schema.String),
  src_ip: nullable(Schema.String),
  action: Schema.String,
  device_id: nullable(Schema.String),
  lease_id: nullable(Schema.String),
  detail: nullable(Schema.String),
});
export type AuditEntry = typeof AuditEntry.Type;

export const LeaseLimits = Schema.Struct({
  max_leases: Usize,
  default_minutes: U32,
  max_minutes: U32,
});
export type LeaseLimits = typeof LeaseLimits.Type;

export const WhoAmI = Schema.Struct({
  principal: Schema.String,
  kind: Schema.String,
  display_name: nullable(Schema.String),
  node: nullable(Schema.String),
  ip: Schema.String,
  admin: Schema.Boolean,
  limits: defaulted(LeaseLimits, { max_leases: 0, default_minutes: 0, max_minutes: 0 }),
});
export type WhoAmI = typeof WhoAmI.Type;

export const IdentityView = Schema.Struct({
  name: Schema.String,
  role: Schema.String,
  principal: Schema.String,
  display_name: nullable(Schema.String),
  admin: Schema.Boolean,
  limits: LeaseLimits,
});
export type IdentityView = typeof IdentityView.Type;

export const AgentStatus = Schema.Struct({
  id: Schema.String,
  hostname: Schema.String,
  version: skipNone(Schema.String),
  agent_device_version: skipNone(Schema.String),
  capabilities: capabilitiesField,
  drained: defaulted(Schema.Boolean, false),
  drain_note: skipNone(Schema.String),
});
export type AgentStatus = typeof AgentStatus.Type;

export const VlogsStatus = Schema.Struct({
  backlog: I64,
  explore: nullable(Schema.String),
});
export type VlogsStatus = typeof VlogsStatus.Type;

export const StatusView = Schema.Struct({
  version: Schema.String,
  agents: Schema.Array(AgentStatus),
  queue: Usize,
  victorialogs: nullable(VlogsStatus),
});
export type StatusView = typeof StatusView.Type;

export const QueueEntry = Schema.Struct({
  id: Schema.String,
  principal: Schema.String,
  queued_at: I64,
  wait_seconds: U32,
  platform: skipNone(Schema.String),
  device: skipNone(Schema.String),
  model: skipNone(Schema.String),
  run_id: skipNone(Schema.String),
  purpose: skipNone(Schema.String),
  reasons: vecSkipEmpty(Schema.String),
});
export type QueueEntry = typeof QueueEntry.Type;

export const QueueView = Schema.Struct({
  waiting: Schema.Array(QueueEntry),
});
export type QueueView = typeof QueueView.Type;

export const HandoverResponse = Schema.Struct({
  lease_id: Schema.String,
  token: Schema.String,
  expires_at: I64,
  agent_device_url: skipNone(Schema.String),
  stream_url: skipNone(Schema.String),
  mjpeg_url: skipNone(Schema.String),
  input_ws_url: skipNone(Schema.String),
});
export type HandoverResponse = typeof HandoverResponse.Type;

export const ReleaseRunResponse = Schema.Struct({
  run_id: Schema.String,
  released_leases: Schema.Array(Schema.String),
  cancelled_waiters: Usize,
});
export type ReleaseRunResponse = typeof ReleaseRunResponse.Type;

export const UsageTotals = Schema.Struct({
  leases: U32,
  seconds: I64,
  principals: U32,
  sticky_hits: U32,
  failed: U32,
});
export type UsageTotals = typeof UsageTotals.Type;

export const DeviceUsage = Schema.Struct({
  device_id: Schema.String,
  seconds: I64,
  leases: U32,
  principals: U32,
});
export type DeviceUsage = typeof DeviceUsage.Type;

export const PrincipalUsage = Schema.Struct({
  principal: Schema.String,
  kind: Schema.String,
  seconds: I64,
  leases: U32,
  devices: U32,
  sticky_hits: U32,
  last_at: I64,
});
export type PrincipalUsage = typeof PrincipalUsage.Type;

export const UsagePoint = Schema.Struct({
  t: I64,
  android: I64,
  ios: I64,
});
export type UsagePoint = typeof UsagePoint.Type;

export const Usage = Schema.Struct({
  from: I64,
  to: I64,
  bucket: I64,
  totals: UsageTotals,
  devices: Schema.Array(DeviceUsage),
  principals: Schema.Array(PrincipalUsage),
  series: Schema.Array(UsagePoint),
});
export type Usage = typeof Usage.Type;

export const HubEvent = Schema.Union([
  Schema.Struct({
    type: Schema.tag("device_changed"),
    device_id: Schema.String,
  }),
  Schema.Struct({
    type: Schema.tag("lease_changed"),
    lease_id: Schema.String,
    device_id: Schema.String,
    action: Schema.String,
  }),
  Schema.Struct({
    type: Schema.tag("agent_changed"),
    agent_id: Schema.String,
    online: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.tag("queue_changed"),
    waiting: Usize,
  }),
  Schema.Struct({
    type: Schema.tag("audit_added"),
    id: I64,
    action: Schema.String,
  }),
]);
export type HubEvent = typeof HubEvent.Type;
export type HubEventType = HubEvent["type"];

/** Body of the SSE `lagged` event a subscriber gets after missing `skipped` events. */
export const Lagged = Schema.Struct({
  skipped: U64,
});
export type Lagged = typeof Lagged.Type;

export const HUB_EVENT_LAGGED = "lagged";

/**
 * One `GET /v1/events` frame: `event` is the hub event's `type` and `id` its sequence number,
 * or `event: lagged` without an `id`.
 */
export const HubSseEvent = Schema.Union([
  Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    event: Schema.Literals([
      "device_changed",
      "lease_changed",
      "agent_changed",
      "queue_changed",
      "audit_added",
    ]),
    data: Schema.fromJsonString(HubEvent),
  }),
  Schema.Struct({
    event: Schema.Literal(HUB_EVENT_LAGGED),
    data: Schema.fromJsonString(Lagged),
  }),
]);
export type HubSseEvent = typeof HubSseEvent.Type;

export const OkResponse = Schema.Struct({
  ok: Schema.Literal(true),
});
export type OkResponse = typeof OkResponse.Type;

export const OK: OkResponse = { ok: true };
