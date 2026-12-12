// oxlint-disable effecttsgo/node-builtin-import -- Fixtures are compared as raw bytes, so they are read from disk.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AgentDeviceProxyHealth, JsonRpcError } from "../src/agentDevice.ts";
import { AgentMsg, HubMsg } from "../src/agentProtocol.ts";
import { DeviceFarmApi, MinutesBody, NoteBody } from "../src/api.ts";
import {
  CatalogPlatform,
  CatalogTemplate,
  type DeviceCapabilities,
  DeviceInfo,
  hasCapability,
  hasNoCapabilities,
  HostHealth,
  LeaseOptions,
  NO_CAPABILITIES,
  parseDeviceKind,
  parseDriverKind,
  parsePlatform,
} from "../src/domain.ts";
import { ApiErrorBody, FarmBadRequest, FarmNoneFree } from "../src/errors.ts";
import { ScreenConfig } from "../src/serveSim.ts";
import {
  Access,
  AuditEntry,
  CatalogView,
  DeviceView,
  HandoverResponse,
  HubEvent,
  HubSseEvent,
  IdentityView,
  Lagged,
  LeaseRequest,
  LeaseView,
  OkResponse,
  QueueView,
  ReleaseRunResponse,
  StatusView,
  Usage,
  WhoAmI,
} from "../src/views.ts";

type WireSchema = Schema.ConstraintCodec<unknown, unknown>;

const fixture = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8");

const pretty = (schema: WireSchema, value: unknown) =>
  `${JSON.stringify(Schema.encodeSync(schema)(value), null, 2)}\n`;

const compact = (schema: WireSchema, value: unknown) =>
  JSON.stringify(Schema.encodeSync(schema)(value));

const decodeJson = (schema: WireSchema, json: string) =>
  Schema.decodeSync(schema)(JSON.parse(json));

const decodeDeviceInfo = Schema.decodeSync(DeviceInfo);
const decodeLeaseRequest = Schema.decodeSync(LeaseRequest);
const decodeCatalogPlatform = Schema.decodeSync(CatalogPlatform);
const decodeDeviceView = Schema.decodeSync(DeviceView);
const encodeHubSseEvent = Schema.encodeSync(HubSseEvent);
const decodeUnknownHubSseEvent = Schema.decodeUnknownSync(HubSseEvent);
const decodeFarmNoneFree = Schema.decodeSync(FarmNoneFree);
const decodeApiErrorBody = Schema.decodeSync(ApiErrorBody);

const ALL_CAPABILITIES: DeviceCapabilities = {
  adb: true,
  agent_device: true,
  stream: true,
  mjpeg: true,
  screenshot: true,
};

const hello: AgentMsg = {
  type: "hello",
  agent_id: "agent-1",
  hostname: "lab-host.example.com",
  version: "0.2.0",
  agent_device_version: "0.14.0",
  capabilities: ALL_CAPABILITIES,
  catalog: [
    {
      id: "ios-sim:iPhone-16:iOS-18-5",
      platform: "ios",
      driver: "ios-simulator",
      model: "iPhone 16",
      class: "phone",
      os_version: "18.5",
      agents: ["agent-1"],
    },
  ],
};

const inventory: AgentMsg = {
  type: "inventory",
  devices: [
    {
      id: "android-TESTANDROID01",
      platform: "android",
      kind: "real",
      driver: "android-usb",
      serial: "TESTANDROID01",
      model: "Pixel 9",
      name: "ExampleCorp Pixel 9",
      os_version: "15",
      class: "phone",
      state: "ready",
      tags: ["usb"],
      capabilities: ALL_CAPABILITIES,
      props: { abi: "arm64-v8a" },
    },
  ],
  catalog: [],
};

const leaseReady: AgentMsg = {
  type: "lease_ready",
  lease_id: "lease0000001",
  ok: true,
  error: null,
  agent_device_token: "ad-token-example",
};

const leaseStart: HubMsg = {
  type: "lease_start",
  lease_id: "lease0000001",
  device_id: "ios-sim-11111111-1111-4111-8111-111111111111",
  holder: "alice@example.com",
  options: {
    agent_device: true,
    mode: "slim",
    except: ["icloud"],
    baseline: "logged-in",
    ephemeral: true,
    run_id: "ci-run-42",
    label: "smoke",
    requester: "onicode",
  },
};

const leaseEnd: HubMsg = {
  type: "lease_end",
  lease_id: "lease0000001",
  device_id: "ios-sim-11111111-1111-4111-8111-111111111111",
  reason: "released",
  stop: true,
};

const openStreams: ReadonlyArray<HubMsg> = (
  [
    { kind: "adb" },
    { kind: "agent_device", lease_id: "lease0000001" },
    { kind: "screenshot" },
    { kind: "video", lease_id: "lease0000001" },
    { kind: "mjpeg", lease_id: "lease0000001" },
    { kind: "input", lease_id: "lease0000001" },
  ] as const
).map((kind, index): HubMsg => ({
  type: "open_stream",
  stream_id: `s-${index + 1}`,
  device_id: "android-TESTANDROID01",
  kind,
}));

const BASE_TS = 1_750_000_000;

const leaseView: LeaseView = {
  id: "lease0000001",
  device_id: "android-TESTANDROID01",
  platform: "android",
  device_name: "ExampleCorp Pixel 9",
  principal: "alice@example.com",
  purpose: "e2e",
  run_id: "ci-run-42",
  label: "smoke",
  created_at: BASE_TS,
  expires_at: BASE_TS + 1800,
  ended_at: null,
  end_reason: null,
  sticky_hit: true,
  access: {
    adb: "farm.example.com:15001",
    agent_device_url: "https://farm.example.com/v1/leases/lease0000001/agent-device",
    agent_device_token: "ad-token-example",
    device_selector: "farm.example.com:15001",
    stream_url: "https://farm.example.com/v1/leases/lease0000001/stream",
    mjpeg_url: "https://farm.example.com/v1/leases/lease0000001/stream.mjpeg",
    input_ws_url: "wss://farm.example.com/v1/leases/lease0000001/input",
    screenshot_url: "https://farm.example.com/v1/leases/lease0000001/screenshot",
  },
};

const snapshots: ReadonlyArray<{
  readonly name: string;
  readonly schema: WireSchema;
  readonly value: unknown;
}> = [
  { name: "protocol_agent_hello", schema: AgentMsg, value: hello },
  { name: "protocol_agent_inventory", schema: AgentMsg, value: inventory },
  { name: "protocol_agent_lease_ready", schema: AgentMsg, value: leaseReady },
  { name: "protocol_hub_lease_start", schema: HubMsg, value: leaseStart },
  { name: "protocol_hub_lease_end", schema: HubMsg, value: leaseEnd },
  { name: "protocol_hub_open_streams", schema: Schema.Array(HubMsg), value: openStreams },
  { name: "protocol_api_lease_view", schema: LeaseView, value: leaseView },
];

describe("Rust insta protocol snapshots", () => {
  it.each(snapshots)("$name encodes byte for byte", ({ name, schema, value }) => {
    expect(pretty(schema, value)).toBe(fixture(name));
  });

  it.each(snapshots)("$name survives decode and re-encode unchanged", ({ name, schema }) => {
    const text = fixture(name);
    expect(pretty(schema, decodeJson(schema, text))).toBe(text);
  });
});

describe("v1 backward compatibility", () => {
  it("decodes a hello without agent_device_version, capabilities or catalog", () => {
    const decoded = decodeJson(
      AgentMsg,
      '{"type":"hello","agent_id":"agent-old","hostname":"old-host","version":"0.1.0"}',
    );
    expect(decoded).toStrictEqual({
      type: "hello",
      agent_id: "agent-old",
      hostname: "old-host",
      version: "0.1.0",
      capabilities: NO_CAPABILITIES,
      catalog: [],
    });
  });

  it("decodes a device without driver, class, tags, capabilities or props", () => {
    const decoded = decodeDeviceInfo({
      id: "android-OLD1",
      platform: "android",
      kind: "real",
      serial: "OLD1",
      model: "Pixel 7",
      name: "Pixel 7",
      os_version: "14",
      state: "ready",
    });
    expect(decoded).toStrictEqual({
      id: "android-OLD1",
      platform: "android",
      kind: "real",
      serial: "OLD1",
      model: "Pixel 7",
      name: "Pixel 7",
      os_version: "14",
      state: "ready",
      tags: [],
      capabilities: NO_CAPABILITIES,
      props: {},
    });
    expect(hasNoCapabilities(decoded.capabilities)).toBe(true);
  });

  it("decodes a minimal lease request with serde defaults", () => {
    expect(decodeLeaseRequest({ platform: "ios" })).toStrictEqual({
      platform: "ios",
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
      agent_device: false,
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
  });

  it("decodes a lease_ready and log without their nullable fields", () => {
    expect(decodeJson(AgentMsg, '{"type":"lease_ready","lease_id":"l","ok":false}')).toStrictEqual({
      type: "lease_ready",
      lease_id: "l",
      ok: false,
      error: null,
      agent_device_token: null,
    });
    expect(decodeJson(AgentMsg, '{"type":"log","message":"m"}')).toStrictEqual({
      type: "log",
      device_id: null,
      message: "m",
    });
  });

  it("flattens host_health and defaults memory_pressure", () => {
    const decoded = decodeJson(AgentMsg, '{"type":"host_health","memory_total_bytes":1024}');
    expect(decoded).toStrictEqual({
      type: "host_health",
      memory_total_bytes: 1024,
      memory_pressure: 0,
      disks: [],
    });
    expect(compact(AgentMsg, decoded)).toBe(
      '{"type":"host_health","memory_total_bytes":1024,"memory_pressure":0}',
    );
  });
});

describe("serde field rules", () => {
  it("encodes BTreeMap fields with sorted keys and omits empty ones", () => {
    const device = decodeDeviceInfo({
      id: "ios-1",
      platform: "ios",
      kind: "virtual",
      serial: "S",
      model: "M",
      name: "N",
      os_version: "18",
      state: "stopped",
      props: { udid: "U", abi: "arm64", screen: "1x1" },
    });
    expect(compact(DeviceInfo, device)).toBe(
      '{"id":"ios-1","platform":"ios","kind":"virtual","serial":"S","model":"M","name":"N","os_version":"18","state":"stopped","capabilities":{"adb":false,"agent_device":false,"stream":false,"mjpeg":false,"screenshot":false},"props":{"abi":"arm64","screen":"1x1","udid":"U"}}',
    );
    const platform = decodeCatalogPlatform({ platform: "android" });
    expect(compact(CatalogPlatform, platform)).toBe('{"platform":"android","modelRuntimes":{}}');
  });

  it("flattens DeviceInfo into DeviceView before the hub fields", () => {
    const view = decodeDeviceView({
      id: "android-A",
      platform: "android",
      kind: "real",
      serial: "A",
      model: "M",
      name: "N",
      os_version: "15",
      state: "ready",
      agent: "agent-1",
      online: true,
      disabled: false,
    });
    expect(compact(DeviceView, view)).toBe(
      '{"id":"android-A","platform":"android","kind":"real","serial":"A","model":"M","name":"N","os_version":"15","state":"ready","capabilities":{"adb":false,"agent_device":false,"stream":false,"mjpeg":false,"screenshot":false},"agent":"agent-1","online":true,"disabled":false,"adb_port":null,"leased_by":null,"lease_id":null,"lease_expires_at":null,"lease_created_at":null,"lease_purpose":null}',
    );
  });

  it("parses the Rust aliases for platforms, kinds, drivers and capabilities", () => {
    expect(parsePlatform("iOS")).toBe("ios");
    expect(parsePlatform("windows")).toBeUndefined();
    expect(parseDeviceKind("Emulator")).toBe("virtual");
    expect(parseDeviceKind("PHYSICAL")).toBe("real");
    expect(parseDriverKind("ios_simulator")).toBe("ios-simulator");
    expect(parseDriverKind("Android-Emulator")).toBe("android-emulator");
    expect(parseDriverKind("android__usb")).toBeUndefined();
    const caps = { ...NO_CAPABILITIES, stream: true, agent_device: true };
    expect(hasCapability(caps, "AVCC")).toBe(true);
    expect(hasCapability(caps, "agent-device")).toBe(true);
    expect(hasCapability(caps, "adb")).toBe(false);
    expect(hasCapability(caps, "nfc")).toBe(false);
  });
});

describe("SSE events", () => {
  it("names each frame after the event type and decodes lagged frames", () => {
    const event: HubSseEvent = {
      id: "7",
      event: "lease_changed",
      data: { type: "lease_changed", lease_id: "l-1", device_id: "dev-1", action: "created" },
    };
    expect(encodeHubSseEvent(event)).toStrictEqual({
      id: "7",
      event: "lease_changed",
      data: '{"type":"lease_changed","lease_id":"l-1","device_id":"dev-1","action":"created"}',
    });
    expect(
      decodeUnknownHubSseEvent({ id: "7", event: "lagged", data: '{"skipped":3}' }),
    ).toStrictEqual({ event: "lagged", data: { skipped: 3 } });
  });
});

describe("HTTP errors", () => {
  it("encodes the Rust error body without _tag", () => {
    const error = new FarmNoneFree({
      error: "none free",
      code: "NONE_FREE",
      hint: "retry with wait",
    });
    expect(compact(FarmNoneFree, error)).toBe(
      '{"error":"none free","code":"NONE_FREE","hint":"retry with wait"}',
    );
    expect(error._tag).toBe("FarmNoneFree");
    expect(error.message).toBe("none free");

    const decoded = decodeFarmNoneFree({ error: "e", code: "NONE_FREE" });
    expect(decoded).toBeInstanceOf(FarmNoneFree);
    expect(compact(FarmNoneFree, decoded)).toBe('{"error":"e","code":"NONE_FREE"}');
    expect(decodeApiErrorBody({ error: "e" })).toStrictEqual({ error: "e" });
  });

  it.effect("is caught by tag", () =>
    Effect.fail(new FarmBadRequest({ error: "bad", code: "INVALID_RANGE" })).pipe(
      Effect.catchTags({ FarmBadRequest: (error) => Effect.succeed(error.code) }),
      Effect.map((code) => expect(code).toBe("INVALID_RANGE")),
    ),
  );
});

describe("DeviceFarmApi", () => {
  it("declares every typed hub route", () => {
    const routes = Object.values(DeviceFarmApi.groups).flatMap((group) =>
      Object.values(group.endpoints).map((endpoint) => `${endpoint.method} ${endpoint.path}`),
    );
    expect(routes.toSorted()).toStrictEqual(
      [
        "GET /v1/whoami",
        "GET /v1/identity",
        "GET /v1/status",
        "GET /v1/catalog",
        "GET /v1/queue",
        "GET /v1/devices",
        "GET /v1/events",
        "GET /v1/devices/:id/screenshot",
        "GET /v1/leases/:id/screenshot",
        "GET /v1/leases/:id/logs",
        "POST /v1/devices/:id/disable",
        "POST /v1/devices/:id/enable",
        "POST /v1/agents/:id/drain",
        "POST /v1/agents/:id/undrain",
        "GET /v1/leases",
        "POST /v1/leases",
        "DELETE /v1/leases",
        "GET /v1/leases/:id",
        "DELETE /v1/leases/:id",
        "POST /v1/leases/:id/renew",
        "POST /v1/leases/:id/handover",
        "GET /v1/audit",
        "GET /v1/stats/usage",
      ].toSorted(),
    );
  });
});

const roundTrips: ReadonlyArray<{ readonly name: string; readonly schema: WireSchema }> = [
  { name: "DeviceInfo", schema: DeviceInfo },
  { name: "CatalogTemplate", schema: CatalogTemplate },
  { name: "CatalogPlatform", schema: CatalogPlatform },
  { name: "LeaseOptions", schema: LeaseOptions },
  { name: "HostHealth", schema: HostHealth },
  { name: "DeviceView", schema: DeviceView },
  { name: "CatalogView", schema: CatalogView },
  { name: "LeaseRequest", schema: LeaseRequest },
  { name: "LeaseView", schema: LeaseView },
  { name: "Access", schema: Access },
  { name: "AuditEntry", schema: AuditEntry },
  { name: "WhoAmI", schema: WhoAmI },
  { name: "IdentityView", schema: IdentityView },
  { name: "StatusView", schema: StatusView },
  { name: "QueueView", schema: QueueView },
  { name: "HandoverResponse", schema: HandoverResponse },
  { name: "ReleaseRunResponse", schema: ReleaseRunResponse },
  { name: "Usage", schema: Usage },
  { name: "HubEvent", schema: HubEvent },
  { name: "HubSseEvent", schema: HubSseEvent },
  { name: "Lagged", schema: Lagged },
  { name: "OkResponse", schema: OkResponse },
  { name: "AgentMsg", schema: AgentMsg },
  { name: "HubMsg", schema: HubMsg },
  { name: "ApiErrorBody", schema: ApiErrorBody },
  { name: "NoteBody", schema: NoteBody },
  { name: "MinutesBody", schema: MinutesBody },
  { name: "ScreenConfig", schema: ScreenConfig },
  { name: "AgentDeviceProxyHealth", schema: AgentDeviceProxyHealth },
  { name: "JsonRpcError", schema: JsonRpcError },
];

const stableOnWire = (schema: WireSchema, value: unknown): boolean => {
  try {
    const json = compact(schema, value);
    return compact(schema, decodeJson(schema, json)) === json;
  } catch {
    return false;
  }
};

describe("Arbitrary wire round-trips", () => {
  it.effect.each(roundTrips)("$name re-encodes to the same JSON after a decode", ({ schema }) =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        Arbitrary.schema(schema),
        (value) => stableOnWire(schema, value),
        { runs: 60, size: 4, seed: 20261209 },
      );
      expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
      expect(result._tag).toBe("Passed");
    }),
  );
});
