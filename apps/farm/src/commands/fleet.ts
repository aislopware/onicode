import { parseDeviceKind, parsePlatform } from "@onicode/devicefarm-contracts/domain";
import type { AgentStatus, DeviceView } from "@onicode/devicefarm-contracts/views";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  deviceStateLabel,
  FarmCliError,
  formatHubEventLine,
  formatRelative,
  formatUtcTimestamp,
  printJson,
  printJsonLine,
  printStderr,
  printStdout,
  renderTable,
} from "../format.ts";
import { makeResolvedClient } from "../runtime.ts";
import { GlobalFlags } from "./rootFlags.ts";

const formatCapabilities = (caps: AgentStatus["capabilities"]): string => {
  const parts: Array<string> = [];
  if (caps.adb) parts.push("adb");
  if (caps.agent_device) parts.push("ad");
  if (caps.stream) parts.push("stream");
  if (caps.mjpeg) parts.push("mjpeg");
  if (caps.screenshot) parts.push("screen");
  return parts.length > 0 ? parts.join(",") : "-";
};

export const renderAgentsTable = (agents: ReadonlyArray<AgentStatus>): string => {
  if (agents.length === 0) return "no agents connected";
  const rows = agents.map((a) => [
    a.id,
    a.hostname || "-",
    a.version ?? "-",
    a.agent_device_version ?? "-",
    a.drained ? (a.drain_note !== undefined ? `drained (${a.drain_note})` : "drained") : "active",
    formatCapabilities(a.capabilities),
  ]);
  return renderTable(["AGENT", "HOST", "VERSION", "AGENT-DEVICE", "STATE", "CAPS"], rows);
};

const filterDevices = (
  devices: ReadonlyArray<DeviceView>,
  opts: {
    readonly platform?: string | undefined;
    readonly kind?: string | undefined;
    readonly free: boolean;
    readonly minePrincipal?: string | undefined;
    readonly all: boolean;
  },
): ReadonlyArray<DeviceView> =>
  devices.filter((d) => {
    if (!opts.all && !d.online && !d.disabled) return false;
    if (opts.platform !== undefined && d.platform !== opts.platform) return false;
    if (opts.kind !== undefined && d.kind !== opts.kind) return false;
    if (opts.free && (d.disabled || !d.online || d.leased_by !== null)) return false;
    if (opts.minePrincipal !== undefined && d.leased_by !== opts.minePrincipal) return false;
    return true;
  });

export const lsCommand = Command.make(
  "ls",
  {
    platform: Flag.String("platform").pipe(
      Flag.withAlias("p"),
      Flag.optional,
      Flag.withDescription("Filter by platform (android, ios)"),
    ),
    kind: Flag.String("kind").pipe(
      Flag.withAlias("k"),
      Flag.optional,
      Flag.withDescription("Filter by device kind (real, virtual)"),
    ),
    free: Flag.Boolean("free").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Show only unleased online devices"),
    ),
    mine: Flag.Boolean("mine").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Show only devices leased by the current principal"),
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withAlias("a"),
      Flag.withDefault(false),
      Flag.withDescription("Include offline devices"),
    ),
  },
  Effect.fn("Command.ls")(function* (opts) {
    const flags = yield* GlobalFlags;
    const platform = Option.isSome(opts.platform) ? parsePlatform(opts.platform.value) : undefined;
    if (Option.isSome(opts.platform) && platform === undefined) {
      return yield* new FarmCliError({
        code: "INVALID_REQUEST",
        reason: `invalid platform '${opts.platform.value}' (expected android or ios)`,
        exitCode: 2,
      });
    }
    const kind = Option.isSome(opts.kind) ? parseDeviceKind(opts.kind.value) : undefined;
    if (Option.isSome(opts.kind) && kind === undefined) {
      return yield* new FarmCliError({
        code: "INVALID_REQUEST",
        reason: `invalid kind '${opts.kind.value}' (expected real or virtual)`,
        exitCode: 2,
      });
    }

    const { client } = yield* makeResolvedClient(flags);
    const devices = yield* client.devices();
    let minePrincipal: string | undefined;
    if (opts.mine) {
      const me = yield* client.whoami();
      minePrincipal = me.principal;
    }

    const filtered = filterDevices(devices, {
      platform,
      kind,
      free: opts.free,
      minePrincipal,
      all: opts.all,
    });

    if (flags.json) {
      yield* printJson(filtered);
      return;
    }

    if (filtered.length === 0) {
      yield* printStdout("no matching devices");
      return;
    }

    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const rows = filtered.map((d) => [
      d.id,
      d.platform,
      d.kind,
      d.model || d.name,
      d.os_version || "-",
      d.agent,
      deviceStateLabel(d, nowSecs),
    ]);
    yield* printStdout(
      renderTable(["ID", "PLATFORM", "KIND", "MODEL", "OS", "AGENT", "STATE"], rows),
    );
  }),
).pipe(
  Command.withAlias("devices"),
  Command.withDescription("List devices available on the target hub"),
);

export const inspectCommand = Command.make(
  "inspect",
  {
    id: Argument.String("device").pipe(Argument.withDescription("Device ID or unique prefix")),
  },
  Effect.fn("Command.inspect")(function* ({ id }) {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const devices = yield* client.devices();
    const exact = devices.find((d) => d.id === id);
    const matches = exact !== undefined ? [exact] : devices.filter((d) => d.id.startsWith(id));
    if (matches.length === 0) {
      return yield* new FarmCliError({
        code: "DEVICE_NOT_FOUND",
        reason: `device '${id}' not found`,
        exitCode: 10,
      });
    }
    if (matches.length > 1) {
      return yield* new FarmCliError({
        code: "AMBIGUOUS_DEVICE",
        reason: `prefix '${id}' matches multiple devices: ${matches.map((d) => d.id).join(", ")}`,
        exitCode: 2,
      });
    }
    const d = matches[0]!;
    if (flags.json) {
      yield* printJson(d);
      return;
    }

    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const lines: Array<string> = [
      `id:           ${d.id}`,
      `name:         ${d.name}`,
      `platform:     ${d.platform} (${d.kind}${d.driver !== undefined ? `, ${d.driver}` : ""})`,
      `model:        ${d.model}${d.class !== undefined ? ` [${d.class}]` : ""}`,
      `os:           ${d.os_version || "-"}`,
      `serial:       ${d.serial}`,
      `agent:        ${d.agent}`,
      `state:        ${deviceStateLabel(d, nowSecs)}`,
      `capabilities: ${formatCapabilities(d.capabilities)}`,
    ];
    if (d.adb_port !== null) lines.push(`adb_port:     ${d.adb_port}`);
    if (d.agent_device_version !== undefined) {
      lines.push(`ad_version:   ${d.agent_device_version}`);
    }
    if (d.tags.length > 0) lines.push(`tags:         ${d.tags.join(", ")}`);
    if (d.detail !== undefined) lines.push(`detail:       ${d.detail}`);
    if (d.lease_id !== null) {
      lines.push(`lease_id:     ${d.lease_id}`);
      if (d.leased_by !== null) lines.push(`leased_by:    ${d.leased_by}`);
      if (d.lease_expires_at !== null) {
        lines.push(
          `expires_at:   ${formatUtcTimestamp(d.lease_expires_at)} (${formatRelative(d.lease_expires_at, nowSecs)})`,
        );
      }
      if (d.lease_purpose !== null) lines.push(`purpose:      ${d.lease_purpose}`);
    }
    const propKeys = Object.keys(d.props).sort();
    if (propKeys.length > 0) {
      lines.push("props:");
      for (const key of propKeys) {
        lines.push(`  ${key}=${d.props[key] ?? ""}`);
      }
    }
    yield* printStdout(lines.join("\n"));
  }),
).pipe(Command.withDescription("Show full details for a device"));

export const statusCommand = Command.make(
  "status",
  {},
  Effect.fn("Command.status")(function* () {
    const flags = yield* GlobalFlags;
    const { client, connection } = yield* makeResolvedClient(flags);
    const st = yield* client.status();
    if (flags.json) {
      yield* printJson(st);
      return;
    }
    const lines: Array<string> = [
      `hub:     ${connection.hubUrl} (${connection.name}, source=${connection.source})`,
      `version: ${st.version}`,
      `agents:  ${st.agents.length}`,
      `queue:   ${st.queue}`,
    ];
    if (st.victorialogs !== null) {
      lines.push(
        `vlogs:   backlog=${st.victorialogs.backlog}${st.victorialogs.explore !== null ? ` (${st.victorialogs.explore})` : ""}`,
      );
    }
    if (st.agents.length > 0) {
      lines.push("", renderAgentsTable(st.agents));
    }
    yield* printStdout(lines.join("\n"));
  }),
).pipe(Command.withDescription("Show hub status, connected agents, and queue depth"));

export const whoamiCommand = Command.make(
  "whoami",
  {},
  Effect.fn("Command.whoami")(function* () {
    const flags = yield* GlobalFlags;
    const { client, connection } = yield* makeResolvedClient(flags);
    const me = yield* client.whoami();
    if (flags.json) {
      yield* printJson(me);
      return;
    }
    const lines: Array<string> = [
      `hub:       ${connection.hubUrl} (${connection.name})`,
      `principal: ${me.principal}`,
      `kind:      ${me.kind}`,
      ...(me.display_name !== null ? [`name:      ${me.display_name}`] : []),
      ...(me.node !== null ? [`node:      ${me.node}`] : []),
      `ip:        ${me.ip}`,
      `admin:     ${me.admin ? "yes" : "no"}`,
      `limits:    max_leases=${me.limits.max_leases}, default=${me.limits.default_minutes}m, max=${me.limits.max_minutes}m`,
    ];
    yield* printStdout(lines.join("\n"));
  }),
).pipe(Command.withDescription("Show caller identity and lease limits on the target hub"));

export const catalogCommand = Command.make(
  "catalog",
  {},
  Effect.fn("Command.catalog")(function* () {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const cat = yield* client.catalog();
    if (flags.json) {
      yield* printJson(cat);
      return;
    }
    if (cat.templates.length === 0 && cat.platforms.length === 0) {
      yield* printStdout("catalog is empty");
      return;
    }
    const sections: Array<string> = [];
    if (cat.templates.length > 0) {
      const rows = cat.templates.map((t) => [
        t.id,
        t.platform,
        t.driver,
        t.model,
        t.os_version,
        t.image_tag ?? "-",
        t.agents.length > 0 ? t.agents.join(",") : "-",
      ]);
      sections.push(
        renderTable(["TEMPLATE", "PLATFORM", "DRIVER", "MODEL", "OS", "IMAGE", "AGENTS"], rows),
      );
    }
    if (cat.platforms.length > 0) {
      const rows: Array<ReadonlyArray<string>> = [];
      for (const p of cat.platforms) {
        const models = Object.keys(p.modelRuntimes).sort();
        for (const model of models) {
          const runtimes = p.modelRuntimes[model] ?? [];
          rows.push([p.platform, model, p.modelClasses[model] ?? "-", runtimes.join(", ") || "-"]);
        }
      }
      if (rows.length > 0) {
        sections.push(renderTable(["PLATFORM", "MODEL", "CLASS", "RUNTIMES"], rows));
      }
    }
    yield* printStdout(sections.join("\n\n"));
  }),
).pipe(Command.withDescription("Show available virtual device templates and runtimes"));

export const queueCommand = Command.make(
  "queue",
  {},
  Effect.fn("Command.queue")(function* () {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const q = yield* client.queue();
    if (flags.json) {
      yield* printJson(q);
      return;
    }
    if (q.waiting.length === 0) {
      yield* printStdout("queue is empty");
      return;
    }
    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const rows = q.waiting.map((entry) => [
      entry.id,
      entry.principal,
      entry.device ?? entry.model ?? entry.platform ?? "any",
      `${entry.wait_seconds}s`,
      formatRelative(entry.queued_at, nowSecs),
      entry.reasons.length > 0 ? entry.reasons.join("; ") : "-",
    ]);
    yield* printStdout(
      renderTable(["ID", "PRINCIPAL", "TARGET", "WAIT", "QUEUED", "REASONS"], rows),
    );
  }),
).pipe(Command.withDescription("Show queued lease waiters on the target hub"));

export const watchCommand = Command.make(
  "watch",
  {
    lastEventId: Flag.String("last-event-id").pipe(
      Flag.optional,
      Flag.withDescription("Resume event stream after the given SSE event ID"),
    ),
  },
  Effect.fn("Command.watch")(function* ({ lastEventId }) {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const stream = client.eventsWithReconnect({
      lastEventId: Option.getOrUndefined(lastEventId),
      failOnAuthError: true,
      onReconnectError: (error, attempt, delaySeconds) => {
        if (!flags.json) {
          void runFork(
            printStderr(
              `watch reconnecting (attempt ${attempt}, retry in ${delaySeconds}s): ${error.message}`,
            ),
          );
        }
      },
    });
    yield* stream.pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* (msg) {
          if (flags.json) {
            if (msg._tag === "Lagged") {
              yield* printJsonLine({ type: "lagged", skipped: msg.skipped });
            } else {
              yield* printJsonLine({
                ...(msg.id !== undefined ? { id: msg.id } : {}),
                ...msg.event,
              });
            }
            return;
          }
          const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          yield* printStdout(formatHubEventLine(msg, nowSecs));
        }),
      ),
    );
  }),
).pipe(Command.withDescription("Stream live hub events over SSE (NDJSON with --json)"));
