import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { DeviceInfo, DriverKind, LeaseOptions } from "@onicode/devicefarm-contracts/domain";

import type { AgentDeviceManager } from "./AgentDeviceProcess.ts";
import { LeaseHealthTracker } from "./LeaseHealthTracker.ts";
import { type Driver, effectiveDriver } from "./drivers/Driver.ts";

export interface KeyedSemaphore<K = string> {
  readonly withPermit: <A, E, R>(key: K, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** Per-key mutex that evicts idle keys once no fibers are waiting on them. */
export const makeKeyedSemaphore = <K = string>(): KeyedSemaphore<K> => {
  const locks = new Map<K, { readonly gate: Semaphore.Semaphore; pending: number }>();
  return {
    withPermit: (key, effect) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const existing = locks.get(key);
          if (existing !== undefined) {
            existing.pending += 1;
            return existing;
          }
          const created = { gate: Semaphore.makeUnsafe(1), pending: 1 };
          locks.set(key, created);
          return created;
        }),
        (entry) => entry.gate.withPermit(effect),
        (entry) =>
          Effect.sync(() => {
            entry.pending -= 1;
            if (entry.pending === 0 && locks.get(key) === entry) {
              locks.delete(key);
            }
          }),
      ),
  };
};

export interface LeaseStartRequest {
  readonly leaseId: string;
  readonly deviceId: string;
  readonly holder: string;
  readonly options: LeaseOptions;
}

export interface LeaseStartResult {
  readonly ok: boolean;
  readonly error: string | null;
  readonly agentDeviceToken: string | null;
  readonly effectiveSerial?: string | undefined;
  readonly effectiveSimctlDeviceSet?: string | undefined;
}

export interface LeaseEndRequest {
  readonly leaseId: string;
  readonly deviceId: string;
  readonly reason: string;
  readonly stop: boolean;
}

export interface LeaseManagerDeps {
  readonly resolveDevice: (deviceId: string) => Effect.Effect<DeviceInfo | undefined>;
  readonly driverFor: (kind: DriverKind) => Driver | undefined;
  readonly agentDevice: AgentDeviceManager | undefined;
  readonly onRelease?: (deviceId: string, device: DeviceInfo | undefined) => Effect.Effect<void>;
}

export interface LeaseHealthHooks {
  readonly logHub: (level: string, message: string) => Effect.Effect<void>;
  readonly requestRescan: Effect.Effect<void>;
}

export interface LeaseManagerHandle {
  readonly start: (request: LeaseStartRequest) => Effect.Effect<LeaseStartResult>;
  readonly end: (request: LeaseEndRequest) => Effect.Effect<void>;
  readonly isLeaseActive: (leaseId: string, deviceId: string) => boolean;
  readonly activeLeases: Effect.Effect<ReadonlyArray<readonly [leaseId: string, deviceId: string]>>;
  readonly checkLeasedDevices: (
    snapshot: ReadonlyMap<string, DeviceInfo>,
    hooks: LeaseHealthHooks,
  ) => Effect.Effect<void>;
  readonly deviceLocks: KeyedSemaphore<string>;
}

/**
 * Coordinates lease start, release, and virtual-device crash recovery. Every mutation for a given
 * `deviceId` runs under a per-device `KeyedSemaphore` so `LeaseStart`, `LeaseEnd`, and reboots
 * never interleave on the same device.
 */
export const make = (deps: LeaseManagerDeps): LeaseManagerHandle => {
  const active = new Map<string, string>();
  const healthTracker = new LeaseHealthTracker();
  const deviceLocks = makeKeyedSemaphore<string>();

  const start = Effect.fn("LeaseManager.start")(function* (
    request: LeaseStartRequest,
  ): Effect.fn.Return<LeaseStartResult> {
    return yield* deviceLocks.withPermit(
      request.deviceId,
      Effect.gen(function* () {
        const device = yield* deps.resolveDevice(request.deviceId);
        if (device === undefined) {
          return {
            ok: false,
            error: `device ${request.deviceId} is not on this agent`,
            agentDeviceToken: null,
          };
        }

        const already = active.has(request.leaseId);
        active.set(request.leaseId, request.deviceId);
        healthTracker.remove(request.leaseId);

        const kind = effectiveDriver(device);
        const driver = deps.driverFor(kind);
        if (driver === undefined) {
          if (!already) active.delete(request.leaseId);
          return {
            ok: false,
            error: `${kind} driver is disabled on this agent`,
            agentDeviceToken: null,
          };
        }

        const prepared = yield* Effect.result(
          driver.prepare(device, {
            leaseId: request.leaseId,
            holder: request.holder,
            options: request.options,
          }),
        );
        if (prepared._tag === "Failure") {
          if (!already) active.delete(request.leaseId);
          return {
            ok: false,
            error: prepared.failure.message,
            agentDeviceToken: null,
          };
        }

        const preparedResult = prepared.success;
        const effectiveTarget = {
          ...(preparedResult?.effectiveSerial === undefined
            ? {}
            : { effectiveSerial: preparedResult.effectiveSerial }),
          ...(preparedResult?.effectiveSimctlDeviceSet === undefined
            ? {}
            : { effectiveSimctlDeviceSet: preparedResult.effectiveSimctlDeviceSet }),
        };

        if (!request.options.agent_device) {
          return { ok: true, error: null, agentDeviceToken: null, ...effectiveTarget };
        }
        if (deps.agentDevice === undefined) {
          if (!already) active.delete(request.leaseId);
          return {
            ok: false,
            error: "agent-device is not set up on this agent",
            agentDeviceToken: null,
          };
        }
        if (already) {
          const existingToken = yield* deps.agentDevice.token(request.leaseId);
          if (existingToken !== undefined) {
            return { ok: true, error: null, agentDeviceToken: existingToken, ...effectiveTarget };
          }
        }
        const started = yield* Effect.result(deps.agentDevice.start(request.leaseId, device));
        if (started._tag === "Failure") {
          if (!already) active.delete(request.leaseId);
          return {
            ok: false,
            error: started.failure.message,
            agentDeviceToken: null,
          };
        }
        return { ok: true, error: null, agentDeviceToken: started.success, ...effectiveTarget };
      }),
    );
  });

  const end = Effect.fn("LeaseManager.end")(function* (request: LeaseEndRequest) {
    yield* deviceLocks.withPermit(
      request.deviceId,
      Effect.gen(function* () {
        active.delete(request.leaseId);
        healthTracker.remove(request.leaseId);
        if (deps.agentDevice !== undefined) {
          yield* deps.agentDevice.stop(request.leaseId);
        }
        const device = yield* deps.resolveDevice(request.deviceId);
        if (deps.onRelease !== undefined) {
          yield* deps.onRelease(request.deviceId, device);
        }
        if (device === undefined) return;
        const driver = deps.driverFor(effectiveDriver(device));
        if (driver !== undefined) {
          yield* driver.release(device, { leaseId: request.leaseId, stop: request.stop });
        }
      }),
    );
  });

  const checkLeasedDevices = Effect.fn("LeaseManager.checkLeasedDevices")(function* (
    snapshot: ReadonlyMap<string, DeviceInfo>,
    hooks: LeaseHealthHooks,
  ) {
    const entries = [...active.entries()];
    for (const [leaseId, deviceId] of entries) {
      const device = snapshot.get(deviceId);
      if (device === undefined) continue;
      const kind = effectiveDriver(device);
      if (kind !== "ios-simulator" && kind !== "android-emulator") continue;

      const action = healthTracker.observe(leaseId, device.state);
      if (action._tag === "Reboot") {
        yield* deviceLocks.withPermit(
          deviceId,
          Effect.gen(function* () {
            if (!active.has(leaseId)) return;
            yield* hooks.logHub(
              "warn",
              `leased device ${deviceId} stopped; reboot attempt ${action.attempt}`,
            );
            const driver = deps.driverFor(kind);
            if (driver?.reboot !== undefined) {
              yield* driver
                .reboot(device)
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(`auto-reboot failed for ${deviceId}: ${error.message}`),
                  ),
                );
            }
            yield* hooks.requestRescan;
          }),
        );
      } else if (action._tag === "DeviceLost") {
        yield* hooks.logHub(
          "error",
          `leased device ${deviceId} (lease ${leaseId}) lost after recovery attempts`,
        );
        healthTracker.remove(leaseId);
      }
    }
  });

  return {
    start,
    end,
    isLeaseActive: (leaseId, deviceId) => active.get(leaseId) === deviceId,
    activeLeases: Effect.sync(() => [...active.entries()]),
    checkLeasedDevices,
    deviceLocks,
  } satisfies LeaseManagerHandle;
};
