import * as Schema from "effect/Schema";

import {
  CatalogTemplate,
  capabilitiesField,
  DeviceInfo,
  HostHealth,
  LeaseOptions,
} from "./domain.ts";
import { IosDiagOp } from "./iosDiag.ts";
import { nullable, skipNone, U32, vecSkipEmpty } from "./serde.ts";

/** Agent -> hub, JSON text frames on the `/agent/connect` WebSocket. */
export const AgentMsg = Schema.Union([
  Schema.Struct({
    type: Schema.tag("hello"),
    agent_id: Schema.String,
    hostname: Schema.String,
    version: Schema.String,
    agent_device_version: skipNone(Schema.String),
    capabilities: capabilitiesField,
    catalog: vecSkipEmpty(CatalogTemplate),
  }),
  Schema.Struct({
    type: Schema.tag("inventory"),
    devices: Schema.Array(DeviceInfo),
    catalog: vecSkipEmpty(CatalogTemplate),
  }),
  Schema.Struct({
    type: Schema.tag("lease_ready"),
    lease_id: Schema.String,
    ok: Schema.Boolean,
    error: nullable(Schema.String),
    agent_device_token: nullable(Schema.String),
    effective_serial: skipNone(Schema.String),
    effective_simctl_device_set: skipNone(Schema.String),
  }),
  Schema.Struct({
    type: Schema.tag("log"),
    device_id: nullable(Schema.String),
    message: Schema.String,
  }),
  Schema.Struct({
    type: Schema.tag("host_health"),
    ...HostHealth.fields,
  }),
]);
export type AgentMsg = typeof AgentMsg.Type;

export const StreamKind = Schema.Union([
  Schema.Struct({ kind: Schema.tag("adb") }),
  Schema.Struct({ kind: Schema.tag("agent_device"), lease_id: Schema.String }),
  Schema.Struct({ kind: Schema.tag("screenshot") }),
  Schema.Struct({ kind: Schema.tag("video"), lease_id: Schema.String }),
  Schema.Struct({ kind: Schema.tag("mjpeg"), lease_id: Schema.String }),
  Schema.Struct({ kind: Schema.tag("input"), lease_id: Schema.String }),
  Schema.Struct({
    kind: Schema.tag("logs"),
    lease_id: Schema.String,
    lines: U32,
    filter: skipNone(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.tag("ios_diag"),
    lease_id: Schema.String,
    op: IosDiagOp,
  }),
]);
export type StreamKind = typeof StreamKind.Type;

/** Hub -> agent, JSON text frames on the `/agent/connect` WebSocket. */
export const HubMsg = Schema.Union([
  Schema.Struct({
    type: Schema.tag("lease_start"),
    lease_id: Schema.String,
    device_id: Schema.String,
    holder: Schema.String,
    options: LeaseOptions,
  }),
  Schema.Struct({
    type: Schema.tag("lease_end"),
    lease_id: Schema.String,
    device_id: Schema.String,
    reason: Schema.String,
    stop: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.tag("open_stream"),
    stream_id: Schema.String,
    device_id: Schema.String,
    kind: StreamKind,
  }),
]);
export type HubMsg = typeof HubMsg.Type;

export const AgentMsgJson = Schema.fromJsonString(AgentMsg);
export const HubMsgJson = Schema.fromJsonString(HubMsg);
