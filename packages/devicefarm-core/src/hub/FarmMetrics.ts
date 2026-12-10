import type {
  DeviceKind,
  DriverKind,
  HostHealth,
  Platform,
} from "@onicode/devicefarm-contracts/domain";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { DevEntry } from "./model.ts";

export const PROM_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export interface CounterSnapshot {
  readonly vlogsShipped: number;
  readonly vlogsErrors: number;
  readonly vlogsLastSuccessTs: number;
  readonly leasesCreated: ReadonlyMap<string, number>;
  readonly leasesEnded: ReadonlyMap<string, number>;
  readonly prepareFailures: ReadonlyMap<string, number>;
  readonly authDenied: ReadonlyMap<string, number>;
}

const KEY_SEPARATOR = "\u0000";
const key = (...parts: ReadonlyArray<string>) => parts.join(KEY_SEPARATOR);
const unkey = (joined: string) => joined.split(KEY_SEPARATOR);

/** Process-lifetime counters for one hub; kept per instance so tests can run several hubs. */
export class FarmMetrics extends Context.Service<
  FarmMetrics,
  {
    readonly vlogsShipped: (rows: number, now: number) => Effect.Effect<void>;
    readonly vlogsError: Effect.Effect<void>;
    readonly leaseCreated: (platform: Platform, kind: DeviceKind) => Effect.Effect<void>;
    readonly leaseEnded: (reason: string) => Effect.Effect<void>;
    readonly prepareFailure: (
      agent: string,
      platform: Platform,
      kind: DeviceKind,
    ) => Effect.Effect<void>;
    readonly authDenied: (channel: string) => Effect.Effect<void>;
    readonly snapshot: Effect.Effect<CounterSnapshot>;
  }
>()("@onicode/devicefarm-core/hub/FarmMetrics") {
  static readonly layer = Layer.sync(FarmMetrics, () => {
    let vlogsShipped = 0;
    let vlogsErrors = 0;
    let vlogsLastSuccessTs = 0;
    const leasesCreated = new Map<string, number>();
    const leasesEnded = new Map<string, number>();
    const prepareFailures = new Map<string, number>();
    const authDenied = new Map<string, number>();
    const bump = (map: Map<string, number>, at: string) =>
      Effect.sync(() => {
        map.set(at, (map.get(at) ?? 0) + 1);
      });
    return FarmMetrics.of({
      vlogsShipped: Effect.fn("FarmMetrics.vlogsShipped")((rows: number, now: number) =>
        Effect.sync(() => {
          vlogsShipped += rows;
          vlogsLastSuccessTs = now;
        }),
      ),
      vlogsError: Effect.sync(() => {
        vlogsErrors += 1;
      }),
      leaseCreated: Effect.fn("FarmMetrics.leaseCreated")((platform: Platform, kind: DeviceKind) =>
        bump(leasesCreated, key(platform, kind)),
      ),
      leaseEnded: Effect.fn("FarmMetrics.leaseEnded")((reason: string) =>
        bump(leasesEnded, reason),
      ),
      prepareFailure: Effect.fn("FarmMetrics.prepareFailure")(
        (agent: string, platform: Platform, kind: DeviceKind) =>
          bump(prepareFailures, key(agent, platform, kind)),
      ),
      authDenied: Effect.fn("FarmMetrics.authDenied")((channel: string) =>
        bump(authDenied, channel),
      ),
      snapshot: Effect.sync(() => ({
        vlogsShipped,
        vlogsErrors,
        vlogsLastSuccessTs,
        leasesCreated: new Map(leasesCreated),
        leasesEnded: new Map(leasesEnded),
        prepareFailures: new Map(prepareFailures),
        authDenied: new Map(authDenied),
      })),
    });
  });
}

export interface MetricsInput {
  readonly version: string;
  readonly uptimeSeconds: number;
  readonly configuredAgents: ReadonlyArray<string>;
  /** Connected agents: drained flag and last host health. */
  readonly connectedAgents: ReadonlyMap<
    string,
    { readonly drained: boolean; readonly health: HostHealth | undefined }
  >;
  readonly drainedAgents: ReadonlySet<string>;
  readonly devices: ReadonlyArray<DevEntry>;
  readonly activeDeviceIds: ReadonlySet<string>;
  readonly queueLength: number;
  readonly vlogsEnabled: boolean;
  readonly vlogsBacklog: number | undefined;
  readonly counters: CounterSnapshot;
}

const escapeLabel = (value: string) =>
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const defaultDriver = (platform: Platform, kind: DeviceKind): DriverKind =>
  platform === "android"
    ? kind === "real"
      ? "android-usb"
      : "android-emulator"
    : kind === "real"
      ? "ios-physical"
      : "vphone";

const parseBattery = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const text = raw.trim().replace(/%+$/, "");
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
};

/** The `/metrics` body, line for line as the Rust hub renders it. */
export const renderPrometheus = (input: MetricsInput): string => {
  let out = "";
  const help = (name: string, text: string, type: "gauge" | "counter") => {
    out += `# HELP ${name} ${text}\n# TYPE ${name} ${type}\n`;
  };
  const sample = (
    name: string,
    labels: ReadonlyArray<readonly [string, string]>,
    value: number | string,
  ) => {
    out += name;
    if (labels.length > 0) {
      out += `{${labels.map(([label, text]) => `${label}="${escapeLabel(text)}"`).join(",")}}`;
    }
    out += ` ${value}\n`;
  };
  const flag = (value: boolean) => (value ? 1 : 0);

  const devices = [...input.devices]
    .map((device) => ({
      id: device.info.id,
      agent: device.agent,
      platform: device.info.platform,
      kind: device.info.kind,
      driver: device.info.driver ?? defaultDriver(device.info.platform, device.info.kind),
      online: device.online,
      ready: device.online && device.info.state === "ready",
      disabled: device.disabled ? "true" : "false",
      battery: parseBattery(device.info.props.battery),
    }))
    .sort((left, right) => compare(left.id, right.id));
  const connected = [...input.connectedAgents.entries()].sort(([left], [right]) =>
    compare(left, right),
  );
  const allAgents = new Set<string>(input.configuredAgents);
  for (const [agent] of connected) allAgents.add(agent);
  for (const device of devices) if (device.agent !== "") allAgents.add(device.agent);
  const agents = [...allAgents].sort(compare);

  help("farm_hub_info", "Device farm hub build metadata.", "gauge");
  sample("farm_hub_info", [["version", input.version]], 1);
  help("farm_hub_uptime_seconds", "Seconds since the hub process started.", "gauge");
  sample("farm_hub_uptime_seconds", [], Math.max(input.uptimeSeconds, 0));

  help(
    "farm_agent_connected",
    "Whether a configured or known agent currently has an active control WebSocket (1=connected, 0=disconnected).",
    "gauge",
  );
  for (const agent of agents) {
    sample("farm_agent_connected", [["agent", agent]], flag(input.connectedAgents.has(agent)));
  }
  help(
    "farm_agent_drained",
    "Whether an agent is currently in maintenance drain (1=drained, 0=active).",
    "gauge",
  );
  for (const agent of agents) {
    const drained =
      input.connectedAgents.get(agent)?.drained === true || input.drainedAgents.has(agent);
    sample("farm_agent_drained", [["agent", agent]], flag(drained));
  }

  const hasMemory = connected.some(
    ([, { health }]) =>
      health !== undefined &&
      (health.memory_total_bytes !== undefined || health.memory_available_bytes !== undefined),
  );
  const hasDisk = connected.some(
    ([, { health }]) => health !== undefined && health.disks.length > 0,
  );
  if (hasMemory) {
    help("farm_agent_host_memory_total_bytes", "Total physical memory on the agent host.", "gauge");
    for (const [agent, { health }] of connected) {
      if (health?.memory_total_bytes !== undefined) {
        sample("farm_agent_host_memory_total_bytes", [["agent", agent]], health.memory_total_bytes);
      }
    }
    help("farm_agent_host_memory_available_bytes", "Available memory on the agent host.", "gauge");
    for (const [agent, { health }] of connected) {
      if (health?.memory_available_bytes !== undefined) {
        sample(
          "farm_agent_host_memory_available_bytes",
          [["agent", agent]],
          health.memory_available_bytes,
        );
      }
    }
    help(
      "farm_agent_host_memory_pressure",
      "Host memory pressure step (0=normal, 1=warn, 2=critical).",
      "gauge",
    );
    for (const [agent, { health }] of connected) {
      if (health !== undefined) {
        sample("farm_agent_host_memory_pressure", [["agent", agent]], health.memory_pressure);
      }
    }
  }
  if (hasDisk) {
    help(
      "farm_agent_host_disk_total_bytes",
      "Total filesystem capacity on a monitored path of the agent host.",
      "gauge",
    );
    for (const [agent, { health }] of connected) {
      for (const disk of health?.disks ?? []) {
        sample(
          "farm_agent_host_disk_total_bytes",
          [
            ["agent", agent],
            ["path", disk.path],
          ],
          disk.total_bytes,
        );
      }
    }
    help(
      "farm_agent_host_disk_available_bytes",
      "Available filesystem space on a monitored path of the agent host.",
      "gauge",
    );
    for (const [agent, { health }] of connected) {
      for (const disk of health?.disks ?? []) {
        sample(
          "farm_agent_host_disk_available_bytes",
          [
            ["agent", agent],
            ["path", disk.path],
          ],
          disk.available_bytes,
        );
      }
    }
  }

  help(
    "farm_device_online",
    "Whether a known device is currently online at its agent (1=online, 0=offline).",
    "gauge",
  );
  for (const device of devices) {
    sample(
      "farm_device_online",
      [
        ["device_id", device.id],
        ["agent", device.agent],
        ["platform", device.platform],
        ["kind", device.kind],
        ["driver", device.driver],
        ["disabled", device.disabled],
      ],
      flag(device.online),
    );
  }
  help(
    "farm_device_ready",
    "Whether a known device is online and in ready state (1=ready, 0=not ready).",
    "gauge",
  );
  for (const device of devices) {
    sample(
      "farm_device_ready",
      [
        ["device_id", device.id],
        ["agent", device.agent],
        ["platform", device.platform],
        ["kind", device.kind],
        ["driver", device.driver],
        ["disabled", device.disabled],
      ],
      flag(device.ready),
    );
  }
  help(
    "farm_device_leased",
    "Whether a known device currently has an active lease (1=leased, 0=free).",
    "gauge",
  );
  const activeByPlatformKind = new Map<string, number>([
    [key("android", "real"), 0],
    [key("android", "virtual"), 0],
    [key("ios", "real"), 0],
    [key("ios", "virtual"), 0],
  ]);
  for (const device of devices) {
    const leased = input.activeDeviceIds.has(device.id);
    if (leased) {
      const at = key(device.platform, device.kind);
      activeByPlatformKind.set(at, (activeByPlatformKind.get(at) ?? 0) + 1);
    }
    sample(
      "farm_device_leased",
      [
        ["device_id", device.id],
        ["agent", device.agent],
        ["platform", device.platform],
        ["kind", device.kind],
      ],
      flag(leased),
    );
  }
  if (devices.some((device) => device.battery !== undefined)) {
    help("farm_device_battery_percent", "Reported battery level (0-100) of a device.", "gauge");
    for (const device of devices) {
      if (device.battery === undefined) continue;
      sample(
        "farm_device_battery_percent",
        [
          ["device_id", device.id],
          ["agent", device.agent],
          ["platform", device.platform],
          ["kind", device.kind],
          ["disabled", device.disabled],
        ],
        device.battery,
      );
    }
  }

  help("farm_leases_active", "Currently active leases by platform and device kind.", "gauge");
  for (const [at, count] of [...activeByPlatformKind.entries()].sort(([left], [right]) =>
    compare(left, right),
  )) {
    const [platform = "", kind = ""] = unkey(at);
    sample(
      "farm_leases_active",
      [
        ["platform", platform],
        ["kind", kind],
      ],
      count,
    );
  }
  help("farm_queue_length", "Number of lease requests currently waiting for a device.", "gauge");
  sample("farm_queue_length", [], input.queueLength);

  const sortedEntries = (map: ReadonlyMap<string, number>) =>
    [...map.entries()].sort(([left], [right]) => compare(left, right));
  help(
    "farm_leases_created_total",
    "Leases successfully prepared and started since hub start.",
    "counter",
  );
  for (const [at, count] of sortedEntries(input.counters.leasesCreated)) {
    const [platform = "", kind = ""] = unkey(at);
    sample(
      "farm_leases_created_total",
      [
        ["platform", platform],
        ["kind", kind],
      ],
      count,
    );
  }
  help("farm_leases_ended_total", "Leases ended since hub start, by reason.", "counter");
  for (const [reason, count] of sortedEntries(input.counters.leasesEnded)) {
    sample("farm_leases_ended_total", [["reason", reason]], count);
  }
  help(
    "farm_lease_prepare_failures_total",
    "Failed device preparations during lease creation since hub start.",
    "counter",
  );
  for (const [at, count] of sortedEntries(input.counters.prepareFailures)) {
    const [agent = "", platform = "", kind = ""] = unkey(at);
    sample(
      "farm_lease_prepare_failures_total",
      [
        ["agent", agent],
        ["platform", platform],
        ["kind", kind],
      ],
      count,
    );
  }
  help("farm_auth_denied_total", "Denied access attempts since hub start, by channel.", "counter");
  for (const [channel, count] of sortedEntries(input.counters.authDenied)) {
    sample("farm_auth_denied_total", [["kind", channel]], count);
  }

  help(
    "farm_vlogs_enabled",
    "Whether VictoriaLogs audit shipping is configured (1=enabled, 0=disabled).",
    "gauge",
  );
  sample("farm_vlogs_enabled", [], flag(input.vlogsEnabled));
  if (input.vlogsBacklog !== undefined) {
    help("farm_vlogs_backlog", "Audit log rows not yet accepted by VictoriaLogs.", "gauge");
    sample("farm_vlogs_backlog", [], input.vlogsBacklog);
    help(
      "farm_vlogs_shipped_total",
      "Audit log rows accepted by VictoriaLogs since hub start.",
      "counter",
    );
    sample("farm_vlogs_shipped_total", [], input.counters.vlogsShipped);
    help(
      "farm_vlogs_errors_total",
      "Failed VictoriaLogs shipping requests since hub start.",
      "counter",
    );
    sample("farm_vlogs_errors_total", [], input.counters.vlogsErrors);
    if (input.counters.vlogsLastSuccessTs > 0) {
      help(
        "farm_vlogs_last_success_timestamp_seconds",
        "Unix timestamp of the last batch accepted by VictoriaLogs.",
        "gauge",
      );
      sample("farm_vlogs_last_success_timestamp_seconds", [], input.counters.vlogsLastSuccessTs);
    }
  }
  return out;
};
