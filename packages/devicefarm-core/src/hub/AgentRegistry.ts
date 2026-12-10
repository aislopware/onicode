import type { AgentMsg, HubMsg } from "@onicode/devicefarm-contracts/agentProtocol";
import {
  type CatalogPlatform,
  type CatalogTemplate,
  type DeviceCapabilities,
  type DeviceInfo,
  type DeviceState,
  type HostHealth,
  LeaseOptions,
  NO_CAPABILITIES,
  parsePlatform,
  type Platform,
} from "@onicode/devicefarm-contracts/domain";
import type { AgentStatus, CatalogView, DeviceView } from "@onicode/devicefarm-contracts/views";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { Audit } from "./Audit.ts";
import { effectiveCapabilities } from "./Choose.ts";
import { DispatchWake } from "./DispatchWake.ts";
import { EventBus } from "./EventBus.ts";
import { HubConfig } from "./HubConfig.ts";
import { LeaseSignals } from "./LeaseSignals.ts";
import { LeaseStore } from "./LeaseStore.ts";
import type { AgentInfo, DevEntry, Principal } from "./model.ts";
import { nowSeconds } from "./util.ts";

export type LeaseReadyMsg = Extract<AgentMsg, { readonly type: "lease_ready" }>;
export type HelloMsg = Extract<AgentMsg, { readonly type: "hello" }>;
export type LeaseEndMsg = Extract<HubMsg, { readonly type: "lease_end" }>;

export interface AdbPortAssignment {
  readonly deviceId: string;
  readonly port: number;
}

export interface LeaseTargetOverride {
  readonly serial?: string | undefined;
  readonly simctlDeviceSet?: string | undefined;
}

interface PendingReadyEntry {
  readonly agentId: string | undefined;
  readonly deferred: Deferred.Deferred<LeaseReadyMsg>;
}

interface LiveAgent extends AgentInfo {
  readonly outbox: Queue.Queue<HubMsg, Cause.Done>;
  readonly kick: Effect.Effect<void>;
}

const OUTBOX_CAPACITY = 1024;
const OUTBOX_SEND_TIMEOUT = Duration.seconds(5);
export const STALE_STATE_TTL_SECS = 3600;

interface TimedLeaseTarget {
  readonly target: LeaseTargetOverride;
  readonly recordedAt: number;
}

interface TimedPendingLeaseEnd {
  readonly msg: LeaseEndMsg;
  readonly queuedAt: number;
}

const DEFAULT_LEASE_OPTIONS: LeaseOptions = {
  agent_device: false,
  except: [],
  ephemeral: false,
};

const decodeLeaseOptionsJson = Schema.decodeUnknownOption(Schema.fromJsonString(LeaseOptions));

export const parseLeaseOptions = (raw: string): LeaseOptions =>
  Option.getOrElse(decodeLeaseOptionsJson(raw), () => DEFAULT_LEASE_OPTIONS);

const compareStrings = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const compareNullableNumber = (left: number | null, right: number | null) => {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return left - right;
};

interface DbDeviceRow {
  readonly id: string;
  readonly platform: string;
  readonly kind: string;
  readonly serial: string;
  readonly model: string;
  readonly name: string;
  readonly os_version: string;
  readonly agent_id: string;
  readonly adb_port: number | null;
  readonly disabled: number;
}

interface DbDrainRow {
  readonly agent_id: string;
  readonly note: string | null;
}

/**
 * Owns connected agents, device inventory, persisted maintenance drain state, offline `LeaseEnd`
 * queueing, and scoped `LeaseReady` waiters.
 */
export class AgentRegistry extends Context.Service<
  AgentRegistry,
  {
    readonly nextConnId: Effect.Effect<number>;
    readonly makeOutbox: Effect.Effect<Queue.Queue<HubMsg, Cause.Done>>;
    readonly registerHello: (
      agentId: string,
      connId: number,
      outbox: Queue.Queue<HubMsg, Cause.Done>,
      kick: Effect.Effect<void>,
      msg: HelloMsg,
    ) => Effect.Effect<void>;
    readonly applyInventory: (
      agentId: string,
      devices: ReadonlyArray<DeviceInfo>,
      catalog: ReadonlyArray<CatalogTemplate>,
    ) => Effect.Effect<void>;
    readonly handleLeaseReady: (agentId: string, msg: LeaseReadyMsg) => Effect.Effect<void>;
    readonly updateHostHealth: (agentId: string, health: HostHealth) => Effect.Effect<void>;
    readonly disconnect: (agentId: string, connId: number) => Effect.Effect<void>;
    readonly sendToAgent: (agentId: string, msg: HubMsg) => Effect.Effect<boolean>;
    readonly sendToDeviceAgent: (deviceId: string, msg: HubMsg) => Effect.Effect<boolean>;
    readonly sendLeaseEnd: (deviceId: string, msg: LeaseEndMsg) => Effect.Effect<boolean>;
    /** Scoped waiter for `LeaseReady`; removes itself automatically on timeout or interruption. */
    readonly acquirePendingReady: (
      leaseId: string,
      agentId?: string,
    ) => Effect.Effect<Deferred.Deferred<LeaseReadyMsg>, never, Scope.Scope>;
    readonly getLeaseTarget: (leaseId: string) => Effect.Effect<LeaseTargetOverride | undefined>;
    readonly clearLeaseTarget: (leaseId: string) => Effect.Effect<void>;
    readonly leaseTargetCount: Effect.Effect<number>;
    readonly pendingLeaseEndCount: Effect.Effect<number>;
    readonly onDisconnect: (
      listener: (agentId: string) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly pendingReadyCount: Effect.Effect<number>;
    readonly getDevice: (deviceId: string) => Effect.Effect<DevEntry | undefined>;
    readonly snapshotDevices: Effect.Effect<ReadonlyMap<string, DevEntry>>;
    readonly agentForDevice: (deviceId: string) => Effect.Effect<string | undefined>;
    readonly getAgentInfo: (agentId: string) => Effect.Effect<AgentInfo | undefined>;
    readonly agentCapabilities: (agentId: string) => Effect.Effect<DeviceCapabilities | undefined>;
    readonly agentCapabilitiesMap: Effect.Effect<ReadonlyMap<string, DeviceCapabilities>>;
    readonly drainedAgentIds: Effect.Effect<ReadonlySet<string>>;
    readonly setDeviceDisabled: (
      deviceId: string,
      disabled: boolean,
      note: string | null,
      actor: Principal,
    ) => Effect.Effect<boolean>;
    readonly drainAgent: (
      agentId: string,
      note: string | null,
      actor: Principal | undefined,
    ) => Effect.Effect<boolean>;
    readonly undrainAgent: (
      agentId: string,
      actor: Principal | undefined,
    ) => Effect.Effect<boolean>;
    readonly agentStatuses: Effect.Effect<ReadonlyArray<AgentStatus>>;
    readonly connectedMetrics: Effect.Effect<
      ReadonlyMap<string, { readonly drained: boolean; readonly health: HostHealth | undefined }>
    >;
    readonly catalogView: Effect.Effect<CatalogView>;
    readonly deviceViews: Effect.Effect<ReadonlyArray<DeviceView>>;
    readonly devicePlatforms: Effect.Effect<ReadonlyMap<string, Platform>>;
    readonly initialAdbPorts: Effect.Effect<ReadonlyArray<AdbPortAssignment>>;
    readonly takeAdbPort: Effect.Effect<AdbPortAssignment, Cause.Done>;
  }
>()("@onicode/devicefarm-core/hub/AgentRegistry") {
  static readonly layer = Layer.effect(
    AgentRegistry,
    Effect.gen(function* () {
      const config = yield* HubConfig;
      const sql = yield* SqlClient.SqlClient;
      const leases = yield* LeaseStore;
      const signals = yield* LeaseSignals;
      const audit = yield* Audit;
      const events = yield* EventBus;
      const dispatchWake = yield* DispatchWake;

      const devices = new Map<string, DevEntry>();
      const agents = new Map<string, LiveAgent>();
      const drainedAgents = new Map<string, string | null>();
      const pendingReady = new Map<string, PendingReadyEntry>();
      const leaseTargets = new Map<string, TimedLeaseTarget>();
      const pendingLeaseEnds = new Map<string, Array<TimedPendingLeaseEnd>>();
      const disconnectListeners = new Set<(agentId: string) => Effect.Effect<void>>();
      const adbPortQueue = yield* Queue.unbounded<AdbPortAssignment, Cause.Done>();
      let connSeq = 1;

      yield* Effect.addFinalizer(() => Effect.sync(() => Queue.endUnsafe(adbPortQueue)));

      const deviceRows = yield* sql<DbDeviceRow>`
        SELECT id, platform, kind, serial, model, name, os_version, agent_id, adb_port, disabled
        FROM devices
      `.pipe(Effect.orDie);
      for (const row of deviceRows) {
        const platform = parsePlatform(row.platform) ?? "android";
        const kind = row.kind === "virtual" ? "virtual" : "real";
        devices.set(row.id, {
          info: {
            id: row.id,
            platform,
            kind,
            serial: row.serial,
            model: row.model,
            name: row.name,
            os_version: row.os_version,
            state: "unavailable",
            detail: "agent offline",
            tags: [],
            capabilities: { ...NO_CAPABILITIES },
            props: {},
          },
          agent: row.agent_id,
          online: false,
          disabled: row.disabled !== 0,
          adbPort: row.adb_port === null ? null : Number(row.adb_port),
        });
      }

      const drainRows = yield* sql<DbDrainRow>`SELECT agent_id, note FROM agent_drain`.pipe(
        Effect.orDie,
      );
      for (const row of drainRows) {
        drainedAgents.set(row.agent_id, row.note);
      }

      const sendToAgent = Effect.fn("AgentRegistry.sendToAgent")(function* (
        agentId: string,
        msg: HubMsg,
      ) {
        const entry = agents.get(agentId);
        if (entry === undefined) return false;
        const offered = yield* Queue.offer(entry.outbox, msg).pipe(
          Effect.timeoutOption(OUTBOX_SEND_TIMEOUT),
        );
        if (Option.isNone(offered)) {
          yield* Effect.logWarning(`agent ${agentId} outbox stalled; disconnecting`);
          yield* entry.kick;
          return false;
        }
        return offered.value;
      });

      const sendToDeviceAgent = Effect.fn("AgentRegistry.sendToDeviceAgent")(function* (
        deviceId: string,
        msg: HubMsg,
      ) {
        const agentId = devices.get(deviceId)?.agent;
        if (agentId === undefined) return false;
        return yield* sendToAgent(agentId, msg);
      });

      // Covered by caller spans (registerHello, applyInventory, updateHostHealth, disconnect, sendLeaseEnd).
      const pruneStaleState = Effect.fnUntraced(function* (now: number) {
        const cutoff = now - STALE_STATE_TTL_SECS;
        for (const [leaseId, entry] of leaseTargets) {
          if (entry.recordedAt < cutoff && !(yield* signals.isActive(leaseId))) {
            leaseTargets.delete(leaseId);
          }
        }
        for (const [agentId, list] of pendingLeaseEnds) {
          const fresh = list.filter((entry) => entry.queuedAt >= cutoff);
          if (fresh.length === 0) {
            pendingLeaseEnds.delete(agentId);
          } else if (fresh.length !== list.length) {
            pendingLeaseEnds.set(agentId, fresh);
          }
        }
      });

      const queuePendingLeaseEnd = (agentId: string, msg: LeaseEndMsg, queuedAt: number) => {
        const list = pendingLeaseEnds.get(agentId) ?? [];
        const existingIndex = list.findIndex((item) => item.msg.lease_id === msg.lease_id);
        if (existingIndex >= 0) {
          const prev = list[existingIndex]!;
          list[existingIndex] = {
            msg: { ...msg, stop: prev.msg.stop || msg.stop },
            queuedAt,
          };
        } else {
          list.push({ msg, queuedAt });
        }
        pendingLeaseEnds.set(agentId, list);
      };

      const sendLeaseEnd = Effect.fn("AgentRegistry.sendLeaseEnd")(function* (
        deviceId: string,
        msg: LeaseEndMsg,
      ) {
        const agentId = devices.get(deviceId)?.agent;
        if (agentId === undefined) return false;
        const sent = yield* sendToAgent(agentId, msg);
        if (!sent) {
          const now = yield* nowSeconds;
          yield* pruneStaleState(now);
          queuePendingLeaseEnd(agentId, msg, now);
        }
        return sent;
      });

      const replayOnHello = Effect.fn("AgentRegistry.replayOnHello")(function* (agentId: string) {
        // Flush lease_end messages queued while offline before replaying still-active leases.
        const queuedEnds = pendingLeaseEnds.get(agentId);
        if (queuedEnds !== undefined && queuedEnds.length > 0) {
          pendingLeaseEnds.delete(agentId);
          for (const entry of queuedEnds) {
            const sent = yield* sendToAgent(agentId, entry.msg);
            if (!sent) queuePendingLeaseEnd(agentId, entry.msg, entry.queuedAt);
          }
        }
        const deviceIds = [...devices.entries()]
          .filter(([, entry]) => entry.agent === agentId)
          .map(([id]) => id);
        for (const deviceId of deviceIds) {
          const active = yield* leases.activeForDevice(deviceId);
          if (active !== undefined) {
            yield* sendToAgent(agentId, {
              type: "lease_start",
              lease_id: active.id,
              device_id: deviceId,
              holder: active.principal,
              options: parseLeaseOptions(active.options),
            });
          }
        }
      });

      const registerHello = Effect.fn("AgentRegistry.registerHello")(function* (
        agentId: string,
        connId: number,
        outbox: Queue.Queue<HubMsg, Cause.Done>,
        kick: Effect.Effect<void>,
        msg: HelloMsg,
      ) {
        agents.set(agentId, {
          connId,
          hostname: msg.hostname,
          version: msg.version,
          agentDeviceVersion: msg.agent_device_version,
          capabilities: msg.capabilities,
          catalog: msg.catalog,
          hostHealth: undefined,
          outbox,
          kick,
        });
        yield* audit.system(
          "agent.connect",
          null,
          null,
          `${agentId} on ${msg.hostname}, farm ${msg.version}`,
        );
        yield* events.emit({ type: "agent_changed", agent_id: agentId, online: true });
        yield* pruneStaleState(yield* nowSeconds);
        yield* replayOnHello(agentId);
      });

      const applyInventory = Effect.fn("AgentRegistry.applyInventory")(function* (
        agentId: string,
        incoming: ReadonlyArray<DeviceInfo>,
        catalog: ReadonlyArray<CatalogTemplate>,
      ) {
        const live = agents.get(agentId);
        if (live !== undefined && catalog.length > 0) {
          agents.set(agentId, { ...live, catalog });
        }
        const now = yield* nowSeconds;
        yield* pruneStaleState(now);
        const seen = new Set<string>();
        const changes: Array<{
          readonly id: string;
          readonly state: DeviceState;
          readonly detail: string | undefined;
        }> = [];
        const newPorts: Array<AdbPortAssignment> = [];

        const rejected: Array<{
          readonly id: string;
          readonly owner: string;
          readonly reason: string;
        }> = [];
        const candidates: Array<DeviceInfo> = [];
        for (const info of incoming) {
          const existing = devices.get(info.id);
          if (existing !== undefined && existing.agent !== agentId) {
            if (existing.online || agents.has(existing.agent)) {
              rejected.push({
                id: info.id,
                owner: existing.agent,
                reason: "owned by online agent",
              });
              continue;
            }
          }
          candidates.push(info);
        }

        const upserted = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const results: Array<{ readonly info: DeviceInfo; readonly port: number | null }> =
                [];
              for (const info of candidates) {
                const existing = devices.get(info.id);
                if (existing !== undefined && existing.agent !== agentId) {
                  if (existing.online || agents.has(existing.agent)) {
                    rejected.push({
                      id: info.id,
                      owner: existing.agent,
                      reason: "owned by online agent",
                    });
                    continue;
                  }
                  const activeLease = yield* sql<{ readonly id: string }>`
                    SELECT id FROM leases WHERE device_id = ${info.id} AND ended_at IS NULL LIMIT 1
                  `;
                  if (activeLease.length > 0) {
                    rejected.push({
                      id: info.id,
                      owner: existing.agent,
                      reason: "attached to active lease",
                    });
                    continue;
                  }
                }
                yield* sql`
                  INSERT INTO devices (id, platform, kind, serial, model, name, os_version, agent_id, first_seen, last_seen)
                  VALUES (${info.id}, ${info.platform}, ${info.kind}, ${info.serial}, ${info.model}, ${info.name}, ${info.os_version}, ${agentId}, ${now}, ${now})
                  ON CONFLICT(id) DO UPDATE SET
                    model = excluded.model,
                    name = excluded.name,
                    os_version = excluded.os_version,
                    agent_id = excluded.agent_id,
                    last_seen = excluded.last_seen
                `;
                const rows = yield* sql<{ readonly adb_port: number | null }>`
                  SELECT adb_port FROM devices WHERE id = ${info.id}
                `;
                let port = rows[0]?.adb_port ?? null;
                if (port === null && info.platform === "android") {
                  const maxRows = yield* sql<{ readonly next_port: number }>`
                    SELECT COALESCE(MAX(adb_port), ${config.adbPortBase - 1}) + 1 AS next_port FROM devices
                  `;
                  port = Number(maxRows[0]?.next_port ?? config.adbPortBase);
                  yield* sql`UPDATE devices SET adb_port = ${port} WHERE id = ${info.id}`;
                  newPorts.push({ deviceId: info.id, port });
                }
                results.push({ info, port: port === null ? null : Number(port) });
              }
              return results;
            }),
          )
          .pipe(Effect.orDie);

        for (const item of rejected) {
          yield* Effect.logWarning(
            `agent ${agentId} cannot claim device ${item.id} (${item.reason} ${item.owner})`,
          );
        }

        for (const { info, port } of upserted) {
          seen.add(info.id);
          const existing = devices.get(info.id);
          if (existing !== undefined) {
            if (!existing.online || existing.info.state !== info.state) {
              changes.push({ id: info.id, state: info.state, detail: info.detail });
            }
            existing.online = true;
            existing.agent = agentId;
            existing.adbPort = port;
            existing.info = info;
          } else {
            changes.push({ id: info.id, state: info.state, detail: info.detail });
            devices.set(info.id, {
              info,
              agent: agentId,
              online: true,
              disabled: false,
              adbPort: port,
            });
          }
        }

        for (const [id, entry] of devices) {
          if (entry.agent === agentId && entry.online && !seen.has(id)) {
            entry.online = false;
            changes.push({ id, state: "unavailable", detail: "gone from agent" });
          }
        }

        for (const assignment of newPorts) {
          Queue.offerUnsafe(adbPortQueue, assignment);
        }

        for (const change of changes) {
          const suffix = change.detail === undefined ? "" : `: ${change.detail}`;
          yield* audit.system(
            "device.state",
            change.id,
            null,
            `${change.state}${suffix}`.toLowerCase(),
          );
          yield* events.emit({ type: "device_changed", device_id: change.id });
        }

        if (changes.length > 0) {
          yield* dispatchWake.wake;
        }
      });

      const recordLeaseTarget = (leaseId: string, msg: LeaseReadyMsg, recordedAt: number): void => {
        const serial = msg.effective_serial?.trim();
        const simctlDeviceSet = msg.effective_simctl_device_set?.trim();
        const hasSerial = serial !== undefined && serial !== "";
        const hasSet = simctlDeviceSet !== undefined && simctlDeviceSet !== "";
        if (hasSerial || hasSet) {
          leaseTargets.set(leaseId, {
            target: {
              ...(hasSerial ? { serial } : {}),
              ...(hasSet ? { simctlDeviceSet } : {}),
            },
            recordedAt,
          });
        }
      };

      const handleLeaseReady = Effect.fn("AgentRegistry.handleLeaseReady")(function* (
        agentId: string,
        msg: LeaseReadyMsg,
      ) {
        const lease = yield* leases.get(msg.lease_id);
        if (lease === undefined) {
          yield* Effect.logWarning(
            `agent ${agentId} sent lease_ready for unknown lease ${msg.lease_id}`,
          );
          return;
        }
        const owner = devices.get(lease.device_id)?.agent;
        if (owner !== agentId) {
          yield* Effect.logWarning(
            `agent ${agentId} sent lease_ready for lease ${msg.lease_id} on device ${lease.device_id} owned by ${owner ?? "none"}`,
          );
          return;
        }
        const waiter = pendingReady.get(msg.lease_id);
        if (waiter !== undefined) {
          if (msg.ok) recordLeaseTarget(msg.lease_id, msg, yield* nowSeconds);
          pendingReady.delete(msg.lease_id);
          Deferred.doneUnsafe(waiter.deferred, Effect.succeed(msg));
          return;
        }
        if (lease.ended_at !== null) return;
        if (msg.ok) {
          recordLeaseTarget(msg.lease_id, msg, yield* nowSeconds);
          if (msg.agent_device_token !== null) {
            yield* leases.setAgentDeviceToken(msg.lease_id, msg.agent_device_token, {
              onlyActive: true,
            });
          }
        } else {
          yield* Effect.logWarning(
            `agent ${agentId} replayed lease ${msg.lease_id} failed: ${msg.error ?? ""}`,
          );
        }
      });

      const disconnect = Effect.fn("AgentRegistry.disconnect")(function* (
        agentId: string,
        connId: number,
      ) {
        const current = agents.get(agentId);
        if (current === undefined || current.connId !== connId) return;
        agents.delete(agentId);
        Queue.endUnsafe(current.outbox);
        for (const listener of Array.from(disconnectListeners)) {
          yield* Effect.ignore(listener(agentId));
        }
        yield* pruneStaleState(yield* nowSeconds);
        for (const [leaseId, entry] of pendingReady) {
          if (entry.agentId === agentId) {
            pendingReady.delete(leaseId);
            Deferred.doneUnsafe(
              entry.deferred,
              Effect.succeed({
                type: "lease_ready",
                lease_id: leaseId,
                ok: false,
                error: `agent ${agentId} disconnected while preparing`,
                agent_device_token: null,
              }),
            );
          }
        }
        const gone: Array<string> = [];
        for (const [id, entry] of devices) {
          if (entry.agent === agentId && entry.online) gone.push(id);
        }
        yield* audit.system(
          "agent.disconnect",
          null,
          null,
          `${agentId}; ${gone.length} device(s) offline`,
        );
        yield* events.emit({ type: "agent_changed", agent_id: agentId, online: false });
        for (const id of gone) {
          const entry = devices.get(id);
          if (entry !== undefined) entry.online = false;
        }
        for (const id of gone) {
          yield* events.emit({ type: "device_changed", device_id: id });
        }
      });

      const acquirePendingReady = (leaseId: string, agentId?: string) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const deferred = Deferred.makeUnsafe<LeaseReadyMsg>();
            pendingReady.set(leaseId, { agentId, deferred });
            return deferred;
          }),
          (deferred) =>
            Effect.sync(() => {
              if (pendingReady.get(leaseId)?.deferred === deferred) {
                pendingReady.delete(leaseId);
              }
            }),
        );

      const isKnownAgent = (agentId: string): boolean => {
        if (agents.has(agentId) || drainedAgents.has(agentId)) return true;
        if (config.agents.some((entry) => entry.id === agentId)) return true;
        for (const entry of devices.values()) {
          if (entry.agent === agentId) return true;
        }
        return false;
      };

      const setDeviceDisabled = Effect.fn("AgentRegistry.setDeviceDisabled")(function* (
        deviceId: string,
        disabled: boolean,
        note: string | null,
        actor: Principal,
      ) {
        const entry = devices.get(deviceId);
        if (entry === undefined) return false;
        entry.disabled = disabled;
        yield* sql`
          UPDATE devices SET disabled = ${disabled ? 1 : 0}, note = ${note} WHERE id = ${deviceId}
        `.pipe(Effect.orDie);
        yield* audit.record(
          actor,
          disabled ? "device.disable" : "device.enable",
          deviceId,
          null,
          note,
        );
        yield* events.emit({ type: "device_changed", device_id: deviceId });
        if (!disabled) yield* dispatchWake.wake;
        return true;
      });

      const drainAgent = Effect.fn("AgentRegistry.drainAgent")(function* (
        agentId: string,
        note: string | null,
        actor: Principal | undefined,
      ) {
        if (!isKnownAgent(agentId)) return false;
        const now = yield* nowSeconds;
        yield* sql`
          INSERT INTO agent_drain (agent_id, note, ts)
          VALUES (${agentId}, ${note}, ${now})
          ON CONFLICT(agent_id) DO UPDATE SET note = excluded.note, ts = excluded.ts
        `.pipe(Effect.orDie);
        drainedAgents.set(agentId, note);
        if (actor !== undefined) {
          yield* audit.record(actor, "agent.drain", null, null, note ?? agentId);
        } else {
          yield* audit.system("agent.drain", null, null, note ?? agentId);
        }
        yield* events.emit({
          type: "agent_changed",
          agent_id: agentId,
          online: agents.has(agentId),
        });
        return true;
      });

      const undrainAgent = Effect.fn("AgentRegistry.undrainAgent")(function* (
        agentId: string,
        actor: Principal | undefined,
      ) {
        if (!isKnownAgent(agentId)) return false;
        yield* sql`DELETE FROM agent_drain WHERE agent_id = ${agentId}`.pipe(Effect.orDie);
        drainedAgents.delete(agentId);
        if (actor !== undefined) {
          yield* audit.record(actor, "agent.undrain", null, null, agentId);
        } else {
          yield* audit.system("agent.undrain", null, null, agentId);
        }
        yield* events.emit({
          type: "agent_changed",
          agent_id: agentId,
          online: agents.has(agentId),
        });
        yield* dispatchWake.wake;
        return true;
      });

      const agentStatuses: Effect.Effect<ReadonlyArray<AgentStatus>> = Effect.sync(() =>
        [...agents.entries()]
          .sort(([left], [right]) => compareStrings(left, right))
          .map(([id, agent]): AgentStatus => {
            const drained = drainedAgents.has(id);
            const drainNote = drained ? (drainedAgents.get(id) ?? undefined) : undefined;
            return {
              id,
              hostname: agent.hostname,
              version: agent.version,
              ...(agent.agentDeviceVersion !== undefined
                ? { agent_device_version: agent.agentDeviceVersion }
                : {}),
              capabilities: agent.capabilities,
              drained,
              ...(drainNote !== undefined ? { drain_note: drainNote } : {}),
            };
          }),
      );

      const catalogView: Effect.Effect<CatalogView> = Effect.sync(() => {
        const templatesById = new Map<
          string,
          { template: CatalogTemplate; agents: Array<string> }
        >();
        const platformsMap = new Map<
          Platform,
          {
            platform: Platform;
            modelRuntimes: Map<string, Array<string>>;
            modelClasses: Map<string, string>;
            modelWorkers: Map<string, Array<string>>;
          }
        >();

        const addToPlatform = (
          platform: Platform,
          model: string,
          osVersion: string,
          deviceClass: string | undefined,
          agentId: string,
        ) => {
          let entry = platformsMap.get(platform);
          if (entry === undefined) {
            entry = {
              platform,
              modelRuntimes: new Map(),
              modelClasses: new Map(),
              modelWorkers: new Map(),
            };
            platformsMap.set(platform, entry);
          }
          const runtimes = entry.modelRuntimes.get(model) ?? [];
          if (osVersion !== "" && !runtimes.includes(osVersion)) runtimes.push(osVersion);
          entry.modelRuntimes.set(model, runtimes);
          if (deviceClass !== undefined && !entry.modelClasses.has(model)) {
            entry.modelClasses.set(model, deviceClass);
          }
          const workers = entry.modelWorkers.get(model) ?? [];
          if (!workers.includes(agentId)) workers.push(agentId);
          entry.modelWorkers.set(model, workers);
        };

        for (const [agentId, agent] of agents) {
          for (const tpl of agent.catalog) {
            const existing = templatesById.get(tpl.id);
            if (existing === undefined) {
              templatesById.set(tpl.id, { template: tpl, agents: [agentId] });
            } else if (!existing.agents.includes(agentId)) {
              existing.agents.push(agentId);
            }
            addToPlatform(tpl.platform, tpl.model, tpl.os_version, tpl.class, agentId);
          }
        }

        for (const dev of devices.values()) {
          if (dev.online && !dev.disabled && dev.info.kind === "virtual") {
            addToPlatform(
              dev.info.platform,
              dev.info.model,
              dev.info.os_version,
              dev.info.class,
              dev.agent,
            );
          }
        }

        const templates: Array<CatalogTemplate> = [...templatesById.entries()]
          .sort(([left], [right]) => compareStrings(left, right))
          .map(([, { template, agents: tplAgents }]) => ({
            ...template,
            agents: [...tplAgents].sort(compareStrings),
          }));

        const platforms: Array<CatalogPlatform> = [...platformsMap.entries()]
          .sort(([left], [right]) => compareStrings(left, right))
          .map(([, entry]) => ({
            platform: entry.platform,
            modelRuntimes: Object.fromEntries(
              [...entry.modelRuntimes.entries()]
                .sort(([l], [r]) => compareStrings(l, r))
                .map(([model, list]) => [model, [...list].sort(compareStrings)]),
            ),
            modelClasses: Object.fromEntries(
              [...entry.modelClasses.entries()].sort(([l], [r]) => compareStrings(l, r)),
            ),
            modelWorkers: Object.fromEntries(
              [...entry.modelWorkers.entries()]
                .sort(([l], [r]) => compareStrings(l, r))
                .map(([model, list]) => [model, [...list].sort(compareStrings)]),
            ),
          }));

        return { platforms, templates };
      });

      const deviceViews = Effect.fn("AgentRegistry.deviceViews")(function* () {
        const active = yield* leases.active;
        const activeByDevice = new Map(active.map((lease) => [lease.device_id, lease] as const));
        const views: Array<DeviceView> = [];
        for (const entry of devices.values()) {
          const lease = activeByDevice.get(entry.info.id);
          const agent = agents.get(entry.agent);
          const caps = effectiveCapabilities(entry, agent?.capabilities);
          views.push({
            ...entry.info,
            capabilities: caps,
            agent: entry.agent,
            online: entry.online,
            disabled: entry.disabled,
            adb_port: entry.adbPort,
            leased_by: lease?.principal ?? null,
            lease_id: lease?.id ?? null,
            lease_expires_at: lease?.expires_at ?? null,
            lease_created_at: lease?.created_at ?? null,
            lease_purpose: lease?.purpose ?? null,
            ...(agent?.agentDeviceVersion !== undefined
              ? { agent_device_version: agent.agentDeviceVersion }
              : {}),
          });
        }
        views.sort(
          (left, right) =>
            compareStrings(left.platform, right.platform) ||
            compareNullableNumber(left.adb_port, right.adb_port) ||
            compareStrings(left.name, right.name),
        );
        return views;
      });

      return AgentRegistry.of({
        nextConnId: Effect.sync(() => connSeq++),
        makeOutbox: Queue.bounded<HubMsg, Cause.Done>(OUTBOX_CAPACITY),
        registerHello,
        applyInventory,
        handleLeaseReady,
        updateHostHealth: Effect.fn("AgentRegistry.updateHostHealth")(function* (
          agentId: string,
          health: HostHealth,
        ) {
          const agent = agents.get(agentId);
          if (agent !== undefined) agent.hostHealth = health;
          yield* pruneStaleState(yield* nowSeconds);
        }),
        disconnect,
        sendToAgent,
        sendToDeviceAgent,
        sendLeaseEnd,
        acquirePendingReady,
        getLeaseTarget: Effect.fn("AgentRegistry.getLeaseTarget")((leaseId: string) =>
          Effect.sync(() => leaseTargets.get(leaseId)?.target),
        ),
        clearLeaseTarget: Effect.fn("AgentRegistry.clearLeaseTarget")((leaseId: string) =>
          Effect.sync(() => {
            leaseTargets.delete(leaseId);
          }),
        ),
        leaseTargetCount: Effect.sync(() => leaseTargets.size),
        pendingLeaseEndCount: Effect.sync(() => {
          let count = 0;
          for (const list of pendingLeaseEnds.values()) count += list.length;
          return count;
        }),
        onDisconnect: Effect.fn("AgentRegistry.onDisconnect")(function* (
          listener: (agentId: string) => Effect.Effect<void>,
        ) {
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              disconnectListeners.add(listener);
            }),
            () =>
              Effect.sync(() => {
                disconnectListeners.delete(listener);
              }),
          );
        }),
        pendingReadyCount: Effect.sync(() => pendingReady.size),
        getDevice: Effect.fn("AgentRegistry.getDevice")((deviceId: string) =>
          Effect.sync(() => devices.get(deviceId)),
        ),
        snapshotDevices: Effect.sync(() => new Map(devices)),
        agentForDevice: Effect.fn("AgentRegistry.agentForDevice")((deviceId: string) =>
          Effect.sync(() => devices.get(deviceId)?.agent),
        ),
        getAgentInfo: Effect.fn("AgentRegistry.getAgentInfo")((agentId: string) =>
          Effect.sync(() => agents.get(agentId)),
        ),
        agentCapabilities: Effect.fn("AgentRegistry.agentCapabilities")((agentId: string) =>
          Effect.sync(() => agents.get(agentId)?.capabilities),
        ),
        agentCapabilitiesMap: Effect.sync(
          () =>
            new Map([...agents.entries()].map(([id, agent]) => [id, agent.capabilities] as const)),
        ),
        drainedAgentIds: Effect.sync(() => new Set(drainedAgents.keys())),
        setDeviceDisabled,
        drainAgent,
        undrainAgent,
        agentStatuses,
        connectedMetrics: Effect.sync(
          () =>
            new Map(
              [...agents.entries()].map(
                ([id, agent]) =>
                  [id, { drained: drainedAgents.has(id), health: agent.hostHealth }] as const,
              ),
            ),
        ),
        catalogView,
        deviceViews: deviceViews(),
        devicePlatforms: Effect.sync(
          () =>
            new Map(
              [...devices.entries()].map(([id, entry]) => [id, entry.info.platform] as const),
            ),
        ),
        initialAdbPorts: Effect.sync(() =>
          [...devices.values()]
            .filter((entry): entry is DevEntry & { adbPort: number } => entry.adbPort !== null)
            .map((entry) => ({ deviceId: entry.info.id, port: entry.adbPort })),
        ),
        takeAdbPort: Queue.take(adbPortQueue),
      });
    }),
  );
}
