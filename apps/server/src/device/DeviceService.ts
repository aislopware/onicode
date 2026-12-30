import type { ThreadId } from "@onicode/contracts/baseSchemas";
import {
  type DeviceActionInput,
  DeviceActionUnavailableError,
  DeviceBootError,
  type DeviceCloseInput,
  type DeviceConfigureInput,
  type DeviceDetail,
  type DeviceDetailInput,
  type DeviceError,
  type DeviceOpenInput,
  type DevicePlatform,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceShutdownInput,
  type DeviceSummary,
  type DeviceEasAccount,
  type DeviceEasAccountInput,
  type DeviceFarmDiscoverResult,
  type DeviceFarmIdentity,
  type DeviceFarmIdentityInput,
  type DeviceHostConfig,
  type EasDeviceHostConfig,
  type FarmDeviceHostConfig,
  type SshDeviceHostConfig,
  type DeviceHostSummary,
  DeviceHostId,
  DeviceId,
  DeviceHostUnavailableError,
  DeviceNotFoundError,
  DeviceOperationError,
  DevicePlatformUnavailableError,
  DeviceEasAccountError,
  DeviceFarmIdentityError,
  LOCAL_DEVICE_HOST_ID,
  LOCAL_DEVICE_HOST_LABEL,
} from "@onicode/contracts/device";
import { extractPng } from "@onicode/shared/png";
import { SshCommandError } from "@onicode/ssh/errors";
import * as FileSystem from "effect/FileSystem";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@onicode/shared/nodeRuntime";
import * as Path from "effect/Path";
import {
  DeviceToolchainInstallError,
  ensureAgentDevice,
  ensureDeviceHub,
} from "./DeviceToolchain.ts";
import {
  agentDeviceCloseOutcome,
  bindAgentDeviceLauncher,
  ensureAgentDeviceShim,
  pruneAgentDeviceLaunchers,
} from "./AgentDeviceShim.ts";
import * as ServerConfig from "../config.ts";
import {
  agentDeviceConfigPath,
  agentDeviceSession,
  writeAgentDeviceConfig,
} from "./AgentDeviceTarget.ts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSettings from "../serverSettings.ts";
import { isLocalSshDeviceHost, remoteSshDeviceHosts } from "./localSshDeviceHost.ts";

import {
  installHostDeviceApp,
  readDeviceDetail,
  readHostDeviceLogs,
  runDeviceAction,
} from "./DeviceActions.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";
import * as EasDeviceHost from "./EasDeviceHost.ts";
import * as FarmDeviceHost from "./FarmDeviceHost.ts";
import type { IosDiagOp } from "@onicode/devicefarm-contracts/iosDiag";
import * as HostProcess from "@onicode/shared/HostProcess";
import { makeExpoApi } from "./ExpoApi.ts";
import * as Exit from "effect/Exit";
import * as LocalDeviceHost from "./LocalDeviceHost.ts";

export const DEVICE_HUB_ROUTE_PREFIX = "/api/device-hub";

const isSshCommandError = Schema.is(SshCommandError);
const isDeviceHostUnavailableError = Schema.is(DeviceHostUnavailableError);

// Only these lines, printed by the bootstrap script itself, are safe to expose from stderr.
const sshProbePrerequisites = new Map([
  [
    "Node is missing from the non-interactive SSH PATH",
    "Connected over SSH, but Node is not on this host's PATH for non-interactive SSH commands.",
  ],
  [
    "Node 24 or newer is required on the device host.",
    "Connected over SSH, but this host's Node is older than 24. Install Node 24 or newer.",
  ],
  [
    "npm is missing from the non-interactive SSH PATH.",
    "Connected over SSH, but npm is not on this host's PATH for non-interactive SSH commands.",
  ],
]);

const sshProbeFailureMessage = (error: DeviceHost.DeviceHostError): string => {
  if (SshDeviceHost.isSshConnectError(error.cause)) return error.cause.message;
  // The probe script misreports Windows (npm is npm.cmd there), so its failure lines mislead.
  if (SshDeviceHost.isSshWindowsHostError(error.cause)) return error.cause.message;
  const cause = error.cause;
  if (
    !isSshCommandError(cause) ||
    cause.exitCode === null ||
    cause.exitCode < 1 ||
    (cause.exitCode > 254 && cause.exitCode !== 9009)
  )
    return "Could not connect to this host over SSH.";

  const prerequisite =
    cause.exitCode === 1
      ? cause.stderr
          .split(/\r?\n/u)
          .map((line) => sshProbePrerequisites.get(line.trim()))
          .find((message) => message !== undefined)
      : undefined;
  if (prerequisite) return prerequisite;

  return `Connected over SSH, but the device host check failed (exit code ${cause.exitCode}).`;
};

const isToolchainInstallError = Schema.is(DeviceToolchainInstallError);

const actionableHostFailure = (error: DeviceHost.DeviceHostError): string | undefined => {
  if (error.platformReason) return error.platformReason;
  if (error.step === "probe") return sshProbeFailureMessage(error);
  if (isToolchainInstallError(error.cause) && error.cause.reason === "npm_not_found")
    return error.cause.message;
  return undefined;
};

export interface DeviceScreenshot {
  readonly device: DeviceSummary;
  readonly png: Uint8Array;
}

export interface DeviceLeaseMetadata {
  readonly leaseId: string;
  readonly hostKind: "farm";
  readonly expiresAt?: string | undefined;
  readonly farmDeviceId?: string | undefined;
}

export type DeviceOpenResult = DeviceSession & {
  readonly lease?: DeviceLeaseMetadata | undefined;
};

export type DeviceServiceOpenInput = Omit<DeviceOpenInput, "deviceId"> & {
  /** Optional when `farm` lease filters select a device or template on a Farm host. */
  readonly deviceId?: DeviceId | undefined;
  readonly farm?: DeviceHost.FarmLeaseOptions | undefined;
};

export type DeviceServiceCloseInput = DeviceCloseInput & {
  /**
   * Release a leased Farm device back to the pool when the last thread closes it.
   * Defaults to `true` on Farm hosts and `false` on other hosts.
   */
  readonly release?: boolean | undefined;
};

export interface DeviceLogsInput {
  readonly hostId?: DeviceHostId | undefined;
  readonly deviceId: DeviceId;
  readonly lines?: number | undefined;
  readonly filter?: string | undefined;
}

export interface DeviceInstallAppInput {
  readonly hostId?: DeviceHostId | undefined;
  readonly deviceId: DeviceId;
  readonly path: string;
  readonly appId?: string | undefined;
}

export interface DeviceIosDiagInput {
  readonly hostId?: DeviceHostId | undefined;
  readonly deviceId: DeviceId;
  readonly op: IosDiagOp;
}

export interface DeviceReadiness extends DeviceHost.DeviceHostReady {
  readonly hostId: DeviceHostId;
}

export interface DeviceAgentReadiness extends DeviceReadiness {
  /** Null when each device has its own daemon; see `DeviceOperations.agentEndpoint`. */
  readonly agentDevice: DeviceHost.AgentDeviceEndpoint | null;
}

const DeviceHostName = Schema.Struct({ id: DeviceHostId, label: Schema.optional(Schema.String) });
const hostName = (host: typeof DeviceHostName.Type) => host.label ?? `host ${host.id}`;

export class DeviceHostAmbiguousError extends Schema.TaggedError<DeviceHostAmbiguousError>()(
  "DeviceHostAmbiguousError",
  { deviceId: DeviceId, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is on more than one host: ${this.hosts.map(hostName).join(", ")}.`;
  }
}

export class DeviceOnOtherHostError extends Schema.TaggedError<DeviceOnOtherHostError>()(
  "DeviceOnOtherHostError",
  { deviceId: DeviceId, host: DeviceHostName, hosts: Schema.Array(DeviceHostName) },
) {
  override get message(): string {
    return `Device ${this.deviceId} is not on ${hostName(this.host)}. It is on ${this.hosts.map(hostName).join(", ")}.`;
  }
}

export class DeviceListFailedError extends Schema.TaggedError<DeviceListFailedError>()(
  "DeviceListFailedError",
  {
    deviceId: DeviceId,
    hosts: Schema.Array(Schema.Struct({ ...DeviceHostName.fields, detail: Schema.String })),
  },
) {
  override get message(): string {
    return `Device ${this.deviceId} is not in the last device list, and listing devices failed on ${this.hosts.map((host) => `${hostName(host)} (${host.detail})`).join(", ")}.`;
  }
}

export const isDeviceListFailedError = Schema.is(DeviceListFailedError);

export class DeviceService extends Context.Service<
  DeviceService,
  {
    readonly testHost: (
      config: SshDeviceHostConfig,
    ) => Effect.Effect<DeviceHostSummary, DeviceError>;
    /** Who an Expo credential signs in as and which Expo projects it can run sessions under. */
    readonly easAccount: (
      input: DeviceEasAccountInput,
    ) => Effect.Effect<DeviceEasAccount, DeviceEasAccountError>;
    /** Who this environment authenticates as against a Device Farm hub, plus fleet counts and limits. */
    readonly farmIdentity: (
      input: DeviceFarmIdentityInput,
    ) => Effect.Effect<DeviceFarmIdentity, DeviceFarmIdentityError>;
    /** Discovers Device Farm hubs configured on this machine (env, farm CLI config, local daemon). */
    readonly farmDiscover: Effect.Effect<DeviceFarmDiscoverResult, DeviceFarmIdentityError>;
    /**
     * The agent-device flags that reach the device: its config and session,
     * and the id agent-device selects it by, which can differ from its id here.
     */
    readonly agentTarget: (input: {
      threadId: ThreadId;
      hostId: DeviceHostId;
      deviceId: DeviceId;
    }) => Effect.Effect<
      {
        readonly agentDeviceId: string | null;
        readonly session: string;
        readonly args: ReadonlyArray<string>;
        readonly installDirectory?: string | undefined;
      },
      DeviceError
    >;
    /**
     * The daemon endpoint, session and device pin for driving a thread's open device in process.
     * Registers the thread's claim on the device as `agentLauncher` does.
     */
    readonly agentBinding: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      DeviceHost.AgentDeviceBinding & {
        readonly session: string;
        readonly platform: DevicePlatform;
        readonly hostKind: DeviceHostSummary["kind"];
      },
      DeviceError
    >;
    /**
     * The command agents run for one agent-device session; it is removed when the session ends.
     * None when the session closed before it could be bound.
     */
    readonly agentLauncher: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
      readonly targetArgs: ReadonlyArray<string>;
    }) => Effect.Effect<Option.Option<string>, DeviceError>;
    readonly state: Effect.Effect<DeviceServiceState>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<DeviceServiceState>, never, Scope.Scope>;
    readonly configure: (
      input: DeviceConfigureInput,
    ) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly list: Effect.Effect<DeviceServiceState, DeviceError>;
    readonly listHost: (
      hostId: DeviceHostId,
      options?: { readonly forceRefresh?: boolean | undefined },
    ) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly updateTool: (tool: "hub" | "agent") => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly inspect: Effect.Effect<DeviceServiceState>;
    readonly retryHost: (hostId: DeviceHostId) => Effect.Effect<DeviceServiceState, DeviceError>;
    readonly reconcileEndedDevices: (
      hostId: DeviceHostId,
      deviceId: DeviceId,
    ) => Effect.Effect<void>;
    readonly open: (
      input: DeviceServiceOpenInput,
      context?: DeviceHost.DeviceOpenContext,
    ) => Effect.Effect<DeviceOpenResult, DeviceError>;
    readonly close: (input: DeviceServiceCloseInput) => Effect.Effect<void, DeviceError>;
    readonly stopLocalHelpers: Effect.Effect<void>;
    readonly shutdown: (input: DeviceShutdownInput) => Effect.Effect<void, DeviceError>;
    readonly detail: (input: DeviceDetailInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly action: (input: DeviceActionInput) => Effect.Effect<DeviceDetail, DeviceError>;
    readonly screenshot: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<DeviceScreenshot, DeviceError>;
    readonly logs: (
      input: DeviceLogsInput,
    ) => Effect.Effect<DeviceHost.DeviceLogsResult, DeviceError>;
    readonly installApp: (
      input: DeviceInstallAppInput,
    ) => Effect.Effect<DeviceHost.DeviceInstallAppResult, DeviceError>;
    readonly iosDiag: (
      input: DeviceIosDiagInput,
    ) => Effect.Effect<DeviceHost.DeviceIosDiagResult, DeviceError>;
    readonly touchLease: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<void>;
    /**
     * The device an id names in the last listing. Ids are unique per host, not across hosts (an
     * Android AVD name can exist on two), so a hostId decides, and without one it must be on a
     * single host. Missing ids fall back to a lone running AVD unless Android discovery failed.
     */
    readonly locateDevice: (input: {
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSummary>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError | DeviceListFailedError
    >;
    /** As `locateDevice`, among the devices a thread has open. */
    readonly locateSession: (input: {
      readonly threadId: ThreadId;
      readonly hostId?: DeviceHostId | undefined;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<
      Option.Option<DeviceSession>,
      DeviceHostAmbiguousError | DeviceOnOtherHostError
    >;
    readonly readiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness, DeviceError>;
    readonly readinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceReadiness | null, DeviceError>;
    readonly agentReadinessIfSupported: (
      hostId?: DeviceHostId,
    ) => Effect.Effect<DeviceAgentReadiness | null, DeviceError>;
    readonly currentReadiness: (hostId?: DeviceHostId) => Effect.Effect<DeviceReadiness | null>;
    readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    /**
     * Other threads' sessions on a device that were handed their own agent-device session, so
     * they may hold the daemon's claim on it. A session the host leases to every thread never is.
     */
    readonly agentClaims: (input: {
      readonly threadId: ThreadId;
      readonly hostId: DeviceHostId;
      readonly deviceId: DeviceId;
    }) => Effect.Effect<ReadonlyArray<DeviceSession>>;
    /**
     * Retires `claim` only if it is still live and `idle` holds when checked under the lifecycle
     * lock. Returns whether it did. Run starts do not take this lock.
     */
    readonly releaseIdleClaim: (
      claim: DeviceSession,
      idle: Effect.Effect<boolean>,
    ) => Effect.Effect<boolean, DeviceError>;
  }
>()("onicode/device/DeviceService") {}

// Opening one pool model or AVD twice gives two devices; then the opened-as id names neither.
const sessionsOpenedBy = (sessions: ReadonlyArray<DeviceSession>, deviceId: DeviceId) => {
  const exact = sessions.filter((session) => session.deviceId === deviceId);
  if (exact.length > 0) return exact;
  const aliased = sessions.filter((session) => session.openedAs === deviceId);
  return aliased.filter((session) =>
    aliased.every(
      (other) => other.hostId !== session.hostId || other.deviceId === session.deviceId,
    ),
  );
};

interface ServiceState {
  readonly state: DeviceServiceState;
}

interface BoundLauncher {
  readonly launcher: string;
  readonly hostId: DeviceHostId;
  readonly deviceId: DeviceId;
}

export interface AgentDeviceLaunchers {
  readonly bind: (input: {
    readonly session: string;
    readonly targetArgs: ReadonlyArray<string>;
    readonly allowInsecureTransport?: boolean;
  }) => Effect.Effect<string, DeviceError>;
  /** Removes every launcher whose session is not in `live`. */
  readonly prune: (live: ReadonlySet<string>) => Effect.Effect<void>;
  /** Ends the agent-device session behind a launcher, which releases its claim on the device. */
  readonly release?: (launcher: string) => Effect.Effect<void>;
}

export const makeWithHosts = Effect.fn("DeviceService.makeWithHosts")(function* (
  hosts: ReadonlyMap<DeviceHostId, DeviceHost.DeviceHost["Service"]>,
  testHost: DeviceService["Service"]["testHost"] = (host) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason: "SSH probing is unavailable in this device service.",
      }),
    ),
  configureAgent: (
    hostId: DeviceHostId,
    endpoint: DeviceHost.AgentDaemonEndpoint & { readonly stateDir?: string | undefined },
    deviceId?: DeviceId,
  ) => Effect.Effect<string, DeviceError> = (hostId) =>
    Effect.fail(
      new DeviceHostUnavailableError({
        hostId,
        reason: "Agent configuration is unavailable in this device service.",
      }),
    ),
  installTool?: (tool: "hub" | "agent") => Effect.Effect<unknown, DeviceError>,
  launchers?: AgentDeviceLaunchers,
  backgroundScope?: Scope.Scope,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const serviceScope = yield* Scope.Scope;
  const lifecycleLock = yield* Semaphore.make(1);
  const ambientScope = yield* Effect.serviceOption(Scope.Scope);
  const reconcileScope =
    backgroundScope ?? (Option.isSome(ambientScope) ? ambientScope.value : yield* Scope.make());
  // Coordinates failed-boot emulator cleanup against concurrent opens adopting the same serial,
  // scoped per host instance so replacing a configured host never collides with an old shutdown.
  type HostCleanupState = {
    failedBootShutdownSeq: number;
    readonly failedBootShutdownAt: Map<string, number>;
    readonly confirmedBootShutdownAt: Map<string, number>;
    readonly adoptingDevices: Map<
      string,
      { count: number; readonly drained: Deferred.Deferred<void> }
    >;
    readonly cleaningUpSerials: Map<string, Deferred.Deferred<void>>;
  };
  const hostCleanupStates = new WeakMap<DeviceHost.DeviceHost["Service"], HostCleanupState>();
  const cleanupStateFor = (host: DeviceHost.DeviceHost["Service"]): HostCleanupState => {
    let entry = hostCleanupStates.get(host);
    if (entry === undefined) {
      entry = {
        failedBootShutdownSeq: 0,
        failedBootShutdownAt: new Map(),
        confirmedBootShutdownAt: new Map(),
        adoptingDevices: new Map(),
        cleaningUpSerials: new Map(),
      };
      hostCleanupStates.set(host, entry);
    }
    return entry;
  };
  const acquireAdoption = Effect.fn("DeviceService.acquireAdoption")(function* (
    cleanup: HostCleanupState,
    serial: string,
  ) {
    const existing = cleanup.adoptingDevices.get(serial);
    if (existing !== undefined) {
      existing.count += 1;
      return;
    }
    cleanup.adoptingDevices.set(serial, { count: 1, drained: yield* Deferred.make<void>() });
  });
  const releaseAdoption = (cleanup: HostCleanupState, serial: string) =>
    lifecycleLock.withPermit(
      Effect.gen(function* () {
        const entry = cleanup.adoptingDevices.get(serial);
        if (entry === undefined) return;
        entry.count -= 1;
        if (entry.count <= 0) {
          cleanup.adoptingDevices.delete(serial);
          yield* Deferred.succeed(entry.drained, undefined);
        }
      }),
    );
  const shutdownUnadoptedFailedBoot =
    (
      host: DeviceHost.DeviceHost["Service"],
    ): NonNullable<DeviceHost.DeviceOpenContext["shutdownUnadoptedFailedBoot"]> =>
    (serial, performShutdown) => {
      const cleanup = cleanupStateFor(host);
      return Effect.gen(function* () {
        const outcome = yield* Deferred.make<void, Effect.Error<typeof performShutdown>>();
        // Fork the entire ownership-check + shutdown workflow into reconcileScope so caller
        // interruption neither strands a claim nor drops cleanup while an adopter is draining.
        const worker = Effect.uninterruptible(
          Effect.gen(function* () {
            for (;;) {
              const step = yield* lifecycleLock.withPermit(
                Effect.gen(function* () {
                  const { state } = yield* SynchronizedRef.get(stateRef);
                  if (
                    hosts.get(host.id) !== host ||
                    state.sessions.some(
                      (session) => session.hostId === host.id && session.deviceId === serial,
                    ) ||
                    cleanup.cleaningUpSerials.has(serial)
                  ) {
                    return { _tag: "skip" as const };
                  }
                  const adopting = cleanup.adoptingDevices.get(serial);
                  if (adopting !== undefined) {
                    return { _tag: "waitAdopter" as const, drained: adopting.drained };
                  }
                  const done = yield* Deferred.make<void>();
                  cleanup.cleaningUpSerials.set(serial, done);
                  return { _tag: "run" as const, done };
                }),
              );
              if (step._tag === "waitAdopter") {
                yield* Effect.interruptible(Deferred.await(step.drained));
                continue;
              }
              if (step._tag === "skip") {
                yield* Effect.logInfo(
                  "Skipping failed-boot emulator shutdown because another open adopted the serial",
                  { hostId: host.id, serial },
                );
                return;
              }
              return yield* Effect.interruptible(performShutdown).pipe(
                Effect.onExit((exit) =>
                  lifecycleLock
                    .withPermit(
                      Effect.gen(function* () {
                        cleanup.cleaningUpSerials.delete(serial);
                        const seq = ++cleanup.failedBootShutdownSeq;
                        cleanup.failedBootShutdownAt.set(serial, seq);
                        if (Exit.isSuccess(exit)) {
                          cleanup.confirmedBootShutdownAt.set(serial, seq);
                          if (hosts.get(host.id) === host) {
                            yield* publish((current) => ({
                              ...current,
                              devices: current.devices.map((candidate) =>
                                candidate.hostId === host.id && candidate.id === serial
                                  ? { ...candidate, booted: false }
                                  : candidate,
                              ),
                            }));
                          }
                        }
                      }),
                    )
                    .pipe(Effect.ensuring(Deferred.succeed(step.done, undefined))),
                ),
              );
            }
          }),
        ).pipe(
          Effect.onExit((exit) => Deferred.done(outcome, exit)),
          Effect.ignore,
        );
        yield* Effect.uninterruptible(Effect.forkIn(worker, reconcileScope));
        return yield* Deferred.await(outcome);
      });
    };
  const readDeviceSettings = settings.getSettings.pipe(
    Effect.map((value) => ({
      enabled: value.enableDeviceSupport,
      agentAccessEnabled: value.enableAgentDeviceAccess,
      onboardingCompleted: value.deviceOnboardingCompleted,
    })),
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({ operation: "settings", reason: "settings_failed", cause }),
    ),
  );
  const initialSettings = yield* readDeviceSettings;

  const statePubSub = yield* PubSub.unbounded<DeviceServiceState>();
  const initialHosts = yield* Effect.forEach(hosts.values(), (host) => host.summary);
  let publishedHosts = new Map(hosts);
  const stateRef = yield* SynchronizedRef.make<ServiceState>({
    state: {
      supportsHostRetry: true,
      supportsToolUpdate: installTool !== undefined,
      supportsToolInspection: true,
      supportsEasHosts: true,
      supportsFarmHosts: true,
      hosts: initialHosts,
      hostStatus: initialSettings.enabled ? "idle" : "disabled",
      hostStatuses: {},
      devices: [],
      sessions: [],
      onboardingCompleted: initialSettings.onboardingCompleted,
      agentAccessEnabled: initialSettings.agentAccessEnabled,
      hubBasePath: DEVICE_HUB_ROUTE_PREFIX,
      revision: 0,
    },
  });

  const launcherLock = yield* Semaphore.make(1);
  /**
   * Agent-device sessions handed out since startup, by the thread's own session name: the
   * launcher and its device, or null for an in-process binding, which has no launcher to release.
   */
  const agentSessions = new Map<string, BoundLauncher | null>();
  /** Sessions on a lease the host shares with every thread; the host ends it, not a retiring thread. */
  const hostSessionLaunchers = new Set<string>();
  // The daemon connection the server already holds ends a session without spawning the CLI, which
  // is left for hosts that have none now.
  const releaseLauncher = Effect.fn("DeviceService.releaseLauncher")(function* (
    session: string,
    { launcher, hostId, deviceId }: BoundLauncher,
  ) {
    const ready = yield* hosts.get(hostId)?.current ?? Effect.succeed(null);
    if (!ready?.releaseAgentSession) return yield* launchers?.release?.(launcher) ?? Effect.void;
    yield* ready
      .releaseAgentSession(session, deviceId)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not end the agent-device session", { launcher, cause }),
        ),
      );
  });
  // Binding and pruning read sessions under the lock, so neither acts on a session list the other has outdated.
  // A retired session's agent-device session ends before its launcher goes, and a reopen of the same
  // device waits for the lock, so the close cannot end the reopened session.
  const pruneLaunchers = launcherLock.withPermit(
    Effect.gen(function* () {
      const { state } = yield* SynchronizedRef.get(stateRef);
      const live = new Set(
        yield* Effect.forEach(state.sessions, (session) =>
          agentDeviceSession(session.threadId, session.hostId, session.deviceId),
        ).pipe(Effect.provideService(Digest.Digest, digest)),
      );
      const retired = [...agentSessions].filter(([session]) => !live.has(session));
      for (const [session] of retired) agentSessions.delete(session);
      const ending = retired.flatMap(([session, bound]) =>
        !hostSessionLaunchers.delete(session) && bound !== null ? [{ session, bound }] : [],
      );
      if (!launchers) return;
      yield* Effect.forEach(ending, ({ session, bound }) => releaseLauncher(session, bound), {
        concurrency: "unbounded",
        discard: true,
      });
      yield* launchers.prune(live);
    }),
  );

  const shutdownWithLaunchers = Effect.fn("DeviceService.shutdownWithLaunchers")(function* (
    sessions: ReadonlyArray<DeviceSession>,
    shutdown: Effect.Effect<void, DeviceError>,
  ) {
    const released: string[] = [];
    for (const session of sessions) {
      const name = yield* agentDeviceSession(
        session.threadId,
        session.hostId,
        session.deviceId,
      ).pipe(Effect.provideService(Digest.Digest, digest));
      const bound = agentSessions.get(name);
      if (!bound || hostSessionLaunchers.has(name)) continue;
      yield* releaseLauncher(name, bound);
      released.push(name);
    }
    // Close while booted, but keep the binding for a retry if power-off fails.
    yield* shutdown;
    for (const name of released) agentSessions.delete(name);
  }, launcherLock.withPermit);

  // Uninterruptible so a committed retirement always prunes, even if its caller is cancelled.
  const publish = (update: (state: DeviceServiceState) => DeviceServiceState) =>
    SynchronizedRef.modifyEffect(stateRef, ({ state }) => {
      const next = { ...update(state), revision: state.revision + 1 };
      const retired = state.sessions.some((session) => !next.sessions.includes(session));
      return PubSub.publish(statePubSub, next).pipe(
        Effect.as([{ next, retired }, { state: next }] as const),
      );
    }).pipe(
      Effect.tap(({ retired }) => (retired ? pruneLaunchers : Effect.void)),
      Effect.map(({ next }) => next),
      Effect.uninterruptible,
    );

  const resolveHost = Effect.fn("DeviceService.resolveHost")(function* (
    hostId: DeviceHostId | undefined,
  ) {
    const id = hostId ?? LOCAL_DEVICE_HOST_ID;
    const host = hosts.get(id);
    if (!host) {
      return yield* new DeviceHostUnavailableError({ hostId: id, reason: "Unknown host." });
    }
    return host;
  });

  interface ListingFailure {
    readonly detail: string;
    readonly androidIncomplete: boolean;
  }

  // Readiness phases replace the shown detail; this restores an incomplete listing's cause once ready.
  const discoveryDetails = new Map<DeviceHostId, string>();
  // Tracks the last failed or incomplete device listing per host separately from readiness so a
  // later readiness check or agent-config error cannot mask a stale device list.
  const failedListings = new Map<DeviceHostId, ListingFailure>();
  const listingRevisions = new Map<DeviceHostId, number>();
  // A listing that started before the last published one must not replace it: it can
  // predate a boot and show the booted emulator as its stopped AVD again.
  let listingStarts = 0;
  const publishedListingStarts = new Map<DeviceHostId, number>();

  const recordListingFailure = (
    host: DeviceHost.DeviceHost["Service"],
    detail: string,
    startedAt: number,
  ) =>
    lifecycleLock.withPermit(
      Effect.gen(function* () {
        if (
          (yield* readDeviceSettings).enabled &&
          hosts.get(host.id) === host &&
          (listingRevisions.get(host.id) ?? 0) === startedAt
        ) {
          failedListings.set(host.id, { detail, androidIncomplete: true });
        }
      }),
    );

  const setHostStatus = (
    hostId: DeviceHostId,
    status: DeviceServiceState["hostStatuses"][string],
    summary?: DeviceHostSummary,
  ) =>
    Effect.suspend(() =>
      !hosts.has(hostId)
        ? SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state))
        : publish((state) => {
            const previous = state.hostStatuses[hostId];
            const detail =
              status.detail ??
              (status.status === "ready" &&
              (previous?.incompletePlatforms || previous?.androidDiscoveryIncomplete)
                ? discoveryDetails.get(hostId)
                : undefined);
            return {
              ...state,
              ...(summary
                ? { hosts: state.hosts.map((host) => (host.id === hostId ? summary : host)) }
                : {}),
              ...(hostId === LOCAL_DEVICE_HOST_ID
                ? { hostStatus: status.status, hostStatusDetail: detail }
                : {}),
              hostStatuses: {
                ...state.hostStatuses,
                [hostId]: {
                  ...(previous?.androidDiscoveryIncomplete
                    ? { androidDiscoveryIncomplete: true }
                    : {}),
                  ...(previous?.incompletePlatforms
                    ? { incompletePlatforms: previous.incompletePlatforms }
                    : {}),
                  ...status,
                  ...(detail ? { detail } : {}),
                },
              },
            };
          }),
    );

  const reportHostFailure = (
    host: DeviceHost.DeviceHost["Service"],
    error: Effect.Error<ReturnType<typeof host.ensureAgentReady>>,
  ) => {
    const detail =
      (error._tag === "DeviceHostError" && actionableHostFailure(error)) || error.message;
    const status = { status: "failed", detail } as const;
    return error._tag === "DeviceHostError" && error.platformReason
      ? Effect.flatMap(host.summary, (summary) => setHostStatus(host.id, status, summary))
      : setHostStatus(host.id, status);
  };

  const readiness: DeviceService["Service"]["readiness"] = Effect.fn("DeviceService.readiness")(
    function* (hostId) {
      const host = yield* resolveHost(hostId);
      if (!(yield* applySettings).enabled) {
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          hostLabel: host.label,
          reason:
            "Device support is off. Enable it in the Device panel before installing or starting device tools.",
        });
      }
      const ready = yield* host
        .ensureReady((status, detail) =>
          setHostStatus(host.id, { status, detail }).pipe(Effect.asVoid),
        )
        .pipe(
          Effect.tapError((error) => reportHostFailure(host, error)),
          Effect.mapError(
            (error) =>
              new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason:
                  error._tag === "NodeRuntimeUnavailableError"
                    ? nodeRuntimeUnavailableMessage("Local device support")
                    : (actionableHostFailure(error) ??
                      `Device support failed during ${error.step}.`),
                cause: error,
              }),
          ),
        );
      if (hosts.get(host.id) !== host)
        return yield* new DeviceHostUnavailableError({
          hostId: host.id,
          hostLabel: host.label,
          reason: "Host configuration changed. Retry the operation.",
        });
      const { state } = yield* SynchronizedRef.get(stateRef);
      if (state.hostStatuses[host.id]?.status !== "ready") {
        yield* setHostStatus(host.id, { status: "ready" });
      }
      return { hostId: host.id, ...ready };
    },
    lifecycleLock.withPermit,
  );

  const readinessIfSupported: DeviceService["Service"]["readinessIfSupported"] = Effect.fn(
    "DeviceService.readinessIfSupported",
  )(function* (hostId) {
    if (!(yield* readDeviceSettings).enabled) return null;
    const host = yield* resolveHost(hostId);
    const summary = yield* host.summary;
    if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
      return null;
    return yield* readiness(host.id);
  });

  const agentReadinessIfSupported: DeviceService["Service"]["agentReadinessIfSupported"] =
    Effect.fn("DeviceService.agentReadinessIfSupported")(function* (hostId) {
      const deviceSettings = yield* applySettings;
      if (!deviceSettings.enabled || !deviceSettings.agentAccessEnabled) return null;
      const host = yield* resolveHost(hostId);
      const summary = yield* host.summary;
      if (summary.kind === "local" && !summary.platforms.some((platform) => platform.available))
        return null;
      const ready = yield* host
        .ensureAgentReady((phase, detail) =>
          setHostStatus(host.id, { status: phase, detail }).pipe(Effect.asVoid),
        )
        .pipe(
          Effect.tapError((error) => reportHostFailure(host, error)),
          Effect.mapError(
            (error) =>
              new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason:
                  error._tag === "NodeRuntimeUnavailableError"
                    ? nodeRuntimeUnavailableMessage("Local device support")
                    : error._tag === "DeviceHostTimeoutError"
                      ? `Agent tools did not start within ${error.timeoutMs} ms.`
                      : error._tag === "AgentDeviceStartError"
                        ? error.message
                        : (actionableHostFailure(error) ??
                          `Device support failed during ${error.step}.`),
                cause: error,
              }),
          ),
        );
      const hostSummaries = yield* Effect.forEach(hosts.values(), (candidate) => candidate.summary);
      yield* publish((state) => ({ ...state, hosts: hostSummaries }));
      yield* setHostStatus(host.id, { status: "ready" });
      return { hostId: host.id, ...ready };
    }, lifecycleLock.withPermit);

  const currentReadiness: DeviceService["Service"]["currentReadiness"] = (hostId) =>
    resolveHost(hostId).pipe(
      Effect.flatMap((host) =>
        host.current.pipe(Effect.map((ready) => (ready ? { hostId: host.id, ...ready } : null))),
      ),
      Effect.orElseSucceed(() => null),
    );

  const fetchDevices = Effect.fn("DeviceService.fetchDevices")(function* (
    ready: DeviceReadiness,
    options?: { readonly forceRefresh?: boolean | undefined },
  ) {
    const { devices, detail, androidDiscoveryIncomplete, incompletePlatforms } = yield* ready
      .devices.listDevices
      ? ready.devices.listDevices(options)
      : ready.devices.list;
    return {
      devices: devices.map((device): DeviceSummary => ({ ...device, hostId: ready.hostId })),
      detail,
      androidDiscoveryIncomplete,
      incompletePlatforms: incompletePlatforms ?? [],
    };
  });

  const refresh = Effect.fn("DeviceService.refresh")(function* (
    ready: DeviceReadiness,
    options?: { readonly forceRefresh?: boolean | undefined },
  ) {
    const host = hosts.get(ready.hostId);
    const cleanup = host === undefined ? undefined : cleanupStateFor(host);
    const cleanupStartSeq = cleanup?.failedBootShutdownSeq ?? 0;
    // A session opened while the listing ran is on a device the listing could
    // not have seen yet; only sessions from before it can be pruned by it.
    const sessionKey = (session: DeviceSession) =>
      `${session.hostId}\u0000${session.deviceId}\u0000${session.threadId}\u0000${session.openedAt}`;
    const { state: startState } = yield* SynchronizedRef.get(stateRef);
    const before = new Set(startState.sessions.map(sessionKey));
    const startedAt = listingRevisions.get(ready.hostId) ?? 0;
    const listingStart = ++listingStarts;
    const { devices, detail, androidDiscoveryIncomplete, incompletePlatforms } =
      yield* fetchDevices(ready, options).pipe(
        Effect.tapError((error) => {
          const detail =
            error._tag === "DeviceOperationError" && isDeviceHostUnavailableError(error.cause)
              ? error.cause.reason
              : error.message;
          return host ? recordListingFailure(host, detail, startedAt) : Effect.void;
        }),
      );
    const hostSummaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
    return yield* lifecycleLock.withPermit(
      Effect.gen(function* () {
        if (!(yield* readDeviceSettings).enabled || !host || hosts.get(ready.hostId) !== host)
          return (yield* SynchronizedRef.get(stateRef)).state;
        if (listingStart < (publishedListingStarts.get(ready.hostId) ?? 0))
          return (yield* SynchronizedRef.get(stateRef)).state;
        publishedListingStarts.set(ready.hostId, listingStart);
        listingRevisions.set(ready.hostId, (listingRevisions.get(ready.hostId) ?? 0) + 1);
        if (incompletePlatforms.length > 0 || androidDiscoveryIncomplete) {
          failedListings.set(ready.hostId, {
            detail: detail ?? "Device listing was incomplete.",
            androidIncomplete:
              incompletePlatforms.includes("android") || androidDiscoveryIncomplete === true,
          });
          if (detail) discoveryDetails.set(ready.hostId, detail);
          else discoveryDetails.delete(ready.hostId);
        } else {
          failedListings.delete(ready.hostId);
          discoveryDetails.delete(ready.hostId);
        }
        return yield* publish((state) => ({
          ...state,
          hosts: hostSummaries,
          ...(ready.hostId === LOCAL_DEVICE_HOST_ID ? { hostStatusDetail: detail } : {}),
          devices: [
            ...state.devices.filter(
              (device) =>
                device.hostId !== ready.hostId || incompletePlatforms.includes(device.platform),
            ),
            ...devices
              .filter(
                (device) =>
                  !incompletePlatforms.includes(device.platform) &&
                  !(
                    cleanup !== undefined &&
                    device.booted &&
                    (cleanup.confirmedBootShutdownAt.get(device.id) ?? 0) > cleanupStartSeq
                  ),
              )
              .map((device) => {
                // The listing may have read a device before a boot or shutdown that finished since.
                const booted = findDevice(state, ready.hostId, device.id)?.booted;
                return booted === undefined ||
                  booted === findDevice(startState, ready.hostId, device.id)?.booted
                  ? device
                  : { ...device, booted };
              }),
          ],
          // A host that ends devices itself (Expo stops sessions at their limits)
          // leaves sessions on devices it no longer lists with nothing to stream.
          // Other hosts can miss a device for one listing, so theirs stay.
          sessions: ready.devices.endsDevices
            ? state.sessions.filter(
                (session) =>
                  session.hostId !== ready.hostId ||
                  !before.has(sessionKey(session)) ||
                  devices.some((device) => device.id === session.deviceId),
              )
            : state.sessions,
          hostStatuses: {
            ...state.hostStatuses,
            [ready.hostId]: {
              status: "ready",
              ...(detail ? { detail } : {}),
              ...(androidDiscoveryIncomplete ? { androidDiscoveryIncomplete } : {}),
              ...(incompletePlatforms.length > 0 ? { incompletePlatforms } : {}),
            },
          },
        }));
      }),
    );
  });

  const refreshSingleHost = Effect.fn("DeviceService.refreshSingleHost")(function* (
    host: DeviceHost.DeviceHost["Service"],
    options?: { readonly forceRefresh?: boolean | undefined },
  ) {
    const startedAt = listingRevisions.get(host.id) ?? 0;
    yield* Effect.gen(function* () {
      const ready = yield* readinessIfSupported(host.id);
      if (ready) yield* refresh(ready, options);
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const detail =
            error._tag === "DeviceHostUnavailableError"
              ? error.reason
              : error._tag === "DeviceOperationError" && isDeviceHostUnavailableError(error.cause)
                ? error.cause.reason
                : error.message;
          if (
            error._tag === "DeviceHostUnavailableError" ||
            (error._tag === "DeviceOperationError" && isDeviceHostUnavailableError(error.cause))
          ) {
            yield* recordListingFailure(host, detail, startedAt);
          }
          return yield* setHostStatus(host.id, { status: "failed", detail });
        }),
      ),
    );
  });

  let appliedSettings = initialSettings;
  const applySettings = Effect.gen(function* () {
    const next = yield* readDeviceSettings;
    const previous = appliedSettings;
    if (
      previous.enabled === next.enabled &&
      previous.agentAccessEnabled === next.agentAccessEnabled &&
      previous.onboardingCompleted === next.onboardingCompleted
    )
      return next;
    if (previous.enabled === next.enabled) {
      if (previous.agentAccessEnabled && !next.agentAccessEnabled) {
        yield* Effect.forEach(hosts.values(), (host) => host.stopAgent, { discard: true });
      }
      yield* publish((state) => ({
        ...state,
        agentAccessEnabled: next.agentAccessEnabled,
        onboardingCompleted: next.onboardingCompleted,
      }));
    } else {
      if (!next.enabled) {
        yield* FiberMap.clear(reconcileFibers);
        yield* Effect.forEach(hosts.values(), (host) => host.stop, { discard: true });
        failedListings.clear();
        discoveryDetails.clear();
      }
      yield* publish((state) => ({
        ...state,
        hostStatus: next.enabled ? "idle" : "disabled",
        hostStatusDetail: undefined,
        hostStatuses: {},
        devices: next.enabled ? state.devices : [],
        sessions: next.enabled ? state.sessions : [],
        bootingDevices: next.enabled ? state.bootingDevices : [],
        agentAccessEnabled: next.agentAccessEnabled,
        onboardingCompleted: next.onboardingCompleted,
      }));
      if (!next.enabled) yield* FiberMap.clear(reconcileFibers);
    }
    appliedSettings = next;
    return next;
  });
  const syncSettings = lifecycleLock.withPermit(applySettings);

  const list: DeviceService["Service"]["list"] = Effect.gen(function* () {
    if (!(yield* syncSettings).enabled) return (yield* SynchronizedRef.get(stateRef)).state;
    yield* Effect.forEach(
      hosts.values(),
      (host) => refreshSingleHost(host, { forceRefresh: false }),
      { concurrency: 4 },
    );
    return (yield* SynchronizedRef.get(stateRef)).state;
  }).pipe(Effect.withSpan("DeviceService.list"));

  const listHost: DeviceService["Service"]["listHost"] = Effect.fn("DeviceService.listHost")(
    function* (hostId, options) {
      const host = yield* resolveHost(hostId);
      if (!(yield* syncSettings).enabled) return (yield* SynchronizedRef.get(stateRef)).state;
      yield* refreshSingleHost(host, { forceRefresh: options?.forceRefresh ?? false });
      return (yield* SynchronizedRef.get(stateRef)).state;
    },
  );

  const inspect = Effect.gen(function* () {
    yield* Effect.forEach(
      hosts.values(),
      (host) =>
        Effect.gen(function* () {
          const result = yield* (host.inspect ?? host.summary).pipe(Effect.result);
          if (hosts.get(host.id) !== host) return;
          if (result._tag === "Failure") {
            yield* publish((state) => ({
              ...state,
              hosts: state.hosts.map((value) =>
                value.id === host.id
                  ? {
                      ...value,
                      toolInspectionError:
                        "Cannot check versions. Reconnect the host and check again. Installed tools have not been changed.",
                    }
                  : value,
              ),
            }));
            return;
          }
          yield* publish((state) => ({
            ...state,
            hosts: state.hosts.map((value) => (value.id === host.id ? result.success : value)),
          }));
        }),
      { concurrency: 4 },
    );
    return (yield* SynchronizedRef.get(stateRef)).state;
  });

  const reconcileFibers = yield* FiberMap.make<DeviceHostId>().pipe(Scope.provide(reconcileScope));
  const reconcileRunningHosts = new Map<DeviceHostId, symbol>();
  const reconcilePendingDevices = new Map<DeviceHostId, Set<DeviceId>>();

  const clearReconcileRun = (hostId: DeviceHostId, runToken: symbol) => {
    if (reconcileRunningHosts.get(hostId) === runToken) {
      reconcileRunningHosts.delete(hostId);
      reconcilePendingDevices.delete(hostId);
    }
  };

  const reconcileEndedDevices: DeviceService["Service"]["reconcileEndedDevices"] = Effect.fn(
    "DeviceService.reconcileEndedDevices",
  )(function* (hostId, deviceId) {
    const enabled = yield* readDeviceSettings.pipe(
      Effect.map((current) => current.enabled),
      Effect.orElseSucceed(() => false),
    );
    if (!enabled) return;
    const { state } = yield* SynchronizedRef.get(stateRef);
    if (
      !state.sessions.some((session) => session.hostId === hostId && session.deviceId === deviceId)
    ) {
      return;
    }
    const ready = yield* currentReadiness(hostId);
    if (!ready?.devices.endsDevices) return;
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        let pending = reconcilePendingDevices.get(hostId);
        if (!pending) {
          pending = new Set();
          reconcilePendingDevices.set(hostId, pending);
        }
        pending.add(deviceId);
        if (reconcileRunningHosts.has(hostId)) return;
        const runToken = Symbol("DeviceService.reconcileEndedDevices");
        reconcileRunningHosts.set(hostId, runToken);
        const runReconcile: Effect.Effect<void> = Effect.gen(function* () {
          while (true) {
            reconcilePendingDevices.delete(hostId);
            const stillEnabled = yield* readDeviceSettings.pipe(
              Effect.map((current) => current.enabled),
              Effect.orElseSucceed(() => false),
            );
            const current = stillEnabled ? yield* currentReadiness(hostId) : null;
            if (!stillEnabled || !current?.devices.endsDevices) {
              clearReconcileRun(hostId, runToken);
              break;
            }
            yield* refresh(current).pipe(Effect.asVoid, Effect.ignore);
            const latest = (yield* SynchronizedRef.get(stateRef)).state;
            const nextPending = reconcilePendingDevices.get(hostId);
            if (
              !nextPending ||
              nextPending.size === 0 ||
              !latest.sessions.some(
                (session) => session.hostId === hostId && nextPending.has(session.deviceId),
              )
            ) {
              clearReconcileRun(hostId, runToken);
              break;
            }
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              clearReconcileRun(hostId, runToken);
            }),
          ),
        );
        yield* Effect.interruptible(runReconcile).pipe(
          FiberMap.run(reconcileFibers, hostId),
          Effect.onError(() =>
            Effect.sync(() => {
              clearReconcileRun(hostId, runToken);
            }),
          ),
        );
      }),
    );
  });

  const retryHost: DeviceService["Service"]["retryHost"] = Effect.fn("DeviceService.retryHost")(
    function* (hostId) {
      const host = yield* resolveHost(hostId);
      if (!(yield* syncSettings).enabled) return (yield* SynchronizedRef.get(stateRef)).state;
      let agentFailed = false;
      const startedAt = listingRevisions.get(hostId) ?? 0;
      yield* Effect.gen(function* () {
        const ready =
          (yield* agentReadinessIfSupported(hostId).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                agentFailed = true;
              }),
            ),
          )) ?? (yield* readinessIfSupported(hostId));
        if (ready) yield* refresh(ready, { forceRefresh: true });
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const detail =
              error._tag === "DeviceHostUnavailableError"
                ? error.reason
                : error._tag === "DeviceOperationError" && isDeviceHostUnavailableError(error.cause)
                  ? error.cause.reason
                  : error.message;
            if (
              !agentFailed &&
              (error._tag === "DeviceHostUnavailableError" ||
                (error._tag === "DeviceOperationError" &&
                  isDeviceHostUnavailableError(error.cause)))
            ) {
              yield* recordListingFailure(host, detail, startedAt);
            }
            return yield* setHostStatus(hostId, { status: "failed", detail });
          }),
        ),
      );
      return (yield* SynchronizedRef.get(stateRef)).state;
    },
  );

  const configure: DeviceService["Service"]["configure"] = Effect.fn("DeviceService.configure")(
    function* (input) {
      const next = yield* lifecycleLock.withPermit(
        Effect.gen(function* () {
          yield* settings
            .updateSettings({
              ...(input.enabled === undefined ? {} : { enableDeviceSupport: input.enabled }),
              ...(input.agentAccessEnabled === undefined
                ? {}
                : { enableAgentDeviceAccess: input.agentAccessEnabled }),
              ...(input.onboardingCompleted === undefined
                ? {}
                : { deviceOnboardingCompleted: input.onboardingCompleted }),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new DeviceOperationError({
                    operation: "configure",
                    reason: "settings_failed",
                    cause,
                  }),
              ),
            );
          return yield* applySettings;
        }),
      );
      if (next.enabled && next.agentAccessEnabled && input.agentAccessEnabled === true) {
        yield* agentReadinessIfSupported();
      }
      return yield* list;
    },
  );

  const findDevice = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    deviceId: DeviceId,
  ): DeviceSummary | undefined =>
    state.devices.find((device) => device.hostId === hostId && device.id === deviceId);

  const namedHost = (state: DeviceServiceState, id: DeviceHostId) => ({
    id,
    label: state.hosts.find((host) => host.id === id)?.label,
  });

  const incompletePlatformDetail = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    platform: DevicePlatform,
  ): string | undefined => {
    const status = state.hostStatuses[hostId];
    if (
      status?.incompletePlatforms?.includes(platform) ||
      (platform === "android" && status?.androidDiscoveryIncomplete === true)
    ) {
      return status.detail ?? "Device listing was incomplete.";
    }
    return undefined;
  };

  const missingAfterRefresh = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    deviceId: DeviceId,
    platform: DevicePlatform,
  ) => {
    const detail = incompletePlatformDetail(state, hostId, platform);
    return Effect.fail(
      detail === undefined
        ? new DeviceNotFoundError({ hostId, deviceId })
        : new DeviceOperationError({
            operation: "list",
            reason: "request_failed",
            cause: new DeviceListFailedError({
              deviceId,
              hosts: [{ ...namedHost(state, hostId), detail }],
            }),
          }),
    );
  };

  const findDeviceOrBootedAvd = (
    state: DeviceServiceState,
    hostId: DeviceHostId,
    deviceId: DeviceId,
    platform: DevicePlatform,
  ): DeviceSummary | undefined => {
    const exact = findDevice(state, hostId, deviceId);
    if (exact) return exact;
    const byFarmDeviceId = state.devices.find(
      (device) =>
        device.hostId === hostId &&
        device.platform === platform &&
        device.farm?.deviceId === deviceId,
    );
    if (byFarmDeviceId) return byFarmDeviceId;
    if (platform !== "android") return undefined;
    if (incompletePlatformDetail(state, hostId, "android") !== undefined) {
      return undefined;
    }
    const byAvdName = state.devices.filter(
      (device) =>
        device.hostId === hostId &&
        device.platform === "android" &&
        !device.physical &&
        device.booted &&
        device.name === deviceId,
    );
    return byAvdName.length === 1 ? byAvdName[0] : undefined;
  };

  const keepsId = (ready: DeviceReadiness, platform: DevicePlatform) =>
    ready.devices.fixedIdPlatforms?.includes(platform) === true;

  const ensurePlatform = Effect.fn("DeviceService.ensurePlatform")(function* (
    host: DeviceHost.DeviceHost["Service"],
    platform: DevicePlatform,
  ) {
    const availability = yield* host.platformAvailability(platform);
    if (!availability.available) {
      return yield* new DevicePlatformUnavailableError({
        hostId: host.id,
        platform,
        reason: availability.reason ?? "Platform toolchain missing.",
      });
    }
  });

  const open: DeviceService["Service"]["open"] = Effect.fn("DeviceService.open")(
    function* (input, context) {
      const farm = input.farm ?? context?.farm;
      const host = yield* resolveHost(input.hostId);
      const hostSummary = yield* host.summary;
      const isFarmHost = hostSummary.kind === "farm";
      if (isFarmHost && farm !== undefined) {
        // Farm filter/wait leases can queue or provision from catalog even when no idle device is listed.
        yield* host.platformAvailability(input.platform).pipe(Effect.ignore);
      } else {
        yield* ensurePlatform(host, input.platform);
      }
      const ready = yield* readiness(host.id);
      const fixedId = keepsId(ready, input.platform);
      let checkedAndroidEncoders = false;
      const ensureAndroidEncoders = Effect.fn("DeviceService.ensureAndroidEncoders")(function* (
        candidate: DeviceSummary,
      ) {
        // Hosts that route their own streams never encode emulator video with serve-emu's ffmpeg.
        if (
          checkedAndroidEncoders ||
          candidate.platform !== "android" ||
          candidate.physical ||
          ready.upstream
        ) {
          return;
        }
        // Resolve the override on the device host the way its hub does.
        const encoders = yield* ready.run(ready.nodePath, [
          "-e",
          `const { spawnSync } = require("node:child_process");
  const result = spawnSync(process.env.SERVE_EMU_FFMPEG?.trim() || "ffmpeg", ["-hide_banner", "-encoders"], {
    stdio: "inherit", timeout: 10000, killSignal: "SIGKILL",
  });
  process.exitCode = result.error ? 1 : (result.status ?? 1);`,
        ]);
        if (encoders.code !== 0) {
          return yield* new DevicePlatformUnavailableError({
            hostId: host.id,
            platform: "android",
            reason:
              "Android emulator video needs working ffmpeg with the libx264 encoder. Install it on the device host's PATH or set SERVE_EMU_FFMPEG there, then retry opening the emulator. After changing PATH or SERVE_EMU_FFMPEG, turn device support off and on for SSH hosts, or restart the local environment server.",
          });
        }
        if (!/^\s*V\S*[ \t]+libx264(?:[ \t]|$)/m.test(`${encoders.stdout}\n${encoders.stderr}`)) {
          return yield* new DevicePlatformUnavailableError({
            hostId: host.id,
            platform: "android",
            reason:
              "Android emulator video needs the libx264 encoder. Install an ffmpeg build that includes libx264 on the device host, then retry opening the emulator. After changing PATH or SERVE_EMU_FFMPEG, turn device support off and on for SSH hosts, or restart the local environment server.",
          });
        }
        checkedAndroidEncoders = true;
      });

      const commitSession = Effect.fn("DeviceService.commitSession")(function* (
        device: DeviceSummary,
      ) {
        if (hosts.get(host.id) !== host)
          return yield* new DeviceHostUnavailableError({
            hostId: host.id,
            hostLabel: host.label,
            reason: "Host configuration changed. Retry the operation.",
          });
        const openedAt = DateTime.formatIso(yield* DateTime.now);
        const openedAs =
          input.deviceId !== undefined && device.id !== input.deviceId ? input.deviceId : undefined;
        const session: DeviceSession = {
          threadId: input.threadId,
          hostId: host.id,
          deviceId: device.id,
          ...(openedAs === undefined ? {} : { openedAs }),
          platform: device.platform,
          openedAt,
        };
        yield* lifecycleLock.withPermit(
          Effect.gen(function* () {
            if (!(yield* readDeviceSettings).enabled)
              return yield* new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason: "Device support was turned off while the device was opening.",
              });
            yield* publish((current) => {
              const replaced = current.sessions.find(
                (existing) =>
                  existing.threadId === session.threadId &&
                  existing.hostId === session.hostId &&
                  existing.deviceId === session.deviceId,
              );
              // Reopening by the booted id keeps the id the device was first opened as.
              const keptOpenedAs = session.openedAs ?? replaced?.openedAs;
              return {
                ...current,
                sessions: [
                  ...current.sessions.filter((existing) => existing !== replaced),
                  keptOpenedAs === undefined ? session : { ...session, openedAs: keptOpenedAs },
                ],
              };
            });
            if (hosts.get(host.id) !== host)
              return yield* new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason: "Host configuration changed. Retry the operation.",
              });
          }),
        );
        if (isFarmHost) {
          const lease: DeviceLeaseMetadata = {
            leaseId: device.farm?.leaseId ?? device.id,
            hostKind: "farm",
            ...(device.farm?.leaseExpiresAt ? { expiresAt: device.farm.leaseExpiresAt } : {}),
            ...(device.farm?.deviceId ? { farmDeviceId: device.farm.deviceId } : {}),
          };
          return { ...session, lease };
        }
        return session;
      });

      const cleanup = cleanupStateFor(host);
      let retriedAfterCleanup = false;
      for (;;) {
        const refreshStartSeq = cleanup.failedBootShutdownSeq;
        let { state } = yield* SynchronizedRef.get(stateRef);
        // `boot: false` must not start a device that only the last listing says is on.
        const known =
          fixedId && input.boot !== false && input.deviceId !== undefined
            ? findDevice(state, host.id, input.deviceId)
            : undefined;
        if (!known) state = yield* refresh(ready, { forceRefresh: false });
        // A device that was not listed again may be gone; say so rather than how starting it failed.
        const orMissing = (error: DeviceError): Effect.Effect<never, DeviceError> =>
          known
            ? refresh(ready, { forceRefresh: true }).pipe(
                Effect.mapError(() => error),
                Effect.flatMap((latest) =>
                  findDevice(latest, host.id, known.id)
                    ? Effect.fail(error)
                    : missingAfterRefresh(latest, host.id, known.id, known.platform),
                ),
              )
            : Effect.fail(error);
        let device: DeviceSummary | undefined;
        if (input.deviceId !== undefined) {
          device = known ?? findDeviceOrBootedAvd(state, host.id, input.deviceId, input.platform);
          if (!device && ready.devices.listDevices) {
            state = yield* refresh(ready, { forceRefresh: true });
            device = findDeviceOrBootedAvd(state, host.id, input.deviceId, input.platform);
          }
          if (!device) {
            const requestedDeviceId = input.deviceId;
            const retryAction = yield* lifecycleLock.withPermit(
              Effect.sync(() => {
                const inFlight = cleanup.cleaningUpSerials.get(requestedDeviceId);
                if (inFlight !== undefined) return { _tag: "wait" as const, cleanup: inFlight };
                if (
                  (cleanup.failedBootShutdownAt.get(requestedDeviceId) ?? 0) > refreshStartSeq ||
                  (input.platform === "android" &&
                    !retriedAfterCleanup &&
                    cleanup.failedBootShutdownSeq > refreshStartSeq)
                ) {
                  return { _tag: "retry" as const };
                }
                return undefined;
              }),
            );
            if (retryAction !== undefined) {
              if (retryAction._tag === "wait") yield* Deferred.await(retryAction.cleanup);
              retriedAfterCleanup = true;
              continue;
            }
            return yield* missingAfterRefresh(state, host.id, requestedDeviceId, input.platform);
          }
        } else if (isFarmHost) {
          const selectorId = DeviceId.make(
            `${FarmDeviceHost.FARM_SELECTOR_PREFIX}${input.platform}`,
          );
          device = {
            hostId: host.id,
            id: selectorId,
            platform: input.platform,
            name: farm?.model?.trim() || (input.platform === "ios" ? "iOS" : "Android"),
            version: farm?.os?.trim() || (input.platform === "ios" ? "iOS" : "Android"),
            booted: false,
            physical: farm?.kind === "real",
            farm: {
              ...(farm?.driver ? { driver: farm.driver } : {}),
              ...(farm?.model ? { model: farm.model } : {}),
              state: "selector",
              agentDevice: true,
              stream: true,
              mjpeg: true,
              screenshot: true,
            },
          };
        } else {
          return yield* new DeviceNotFoundError({
            hostId: host.id,
            deviceId: DeviceId.make(input.platform),
          });
        }
        if (
          retriedAfterCleanup &&
          state.hostStatuses[host.id]?.incompletePlatforms?.includes(device.platform) === true
        ) {
          return yield* missingAfterRefresh(state, host.id, device.id, device.platform);
        }
        yield* ensureAndroidEncoders(device);
        if (!device.booted && input.boot !== false) {
          const booting = { ...device, threadId: input.threadId };
          yield* publish((current) => ({
            ...current,
            bootingDevices: [
              ...(current.bootingDevices ?? []).filter(
                (entry) => entry.hostId !== booting.hostId || entry.id !== booting.id,
              ),
              booting,
            ],
          }));
          const bootedId = yield* ready.devices
            .boot(device, {
              ...context,
              threadId: input.threadId,
              shutdownUnadoptedFailedBoot: shutdownUnadoptedFailedBoot(host),
              ...(farm ? { farm } : {}),
            })
            .pipe(
              Effect.catch(orMissing),
              Effect.ensuring(
                publish((current) => ({
                  ...current,
                  bootingDevices: (current.bootingDevices ?? []).filter(
                    (entry) => entry.hostId !== booting.hostId || entry.id !== booting.id,
                  ),
                })),
              ),
            );
          const openingDevice = device;
          // Wait for any in-flight failed-boot cleanup on the same serial before claiming adoption,
          // so finalizeBooted always runs under an interruption-safe adoption claim.
          const claimBootedAndFinalize: Effect.Effect<DeviceOpenResult, DeviceError> =
            Effect.suspend(() =>
              Effect.acquireUseRelease(
                lifecycleLock.withPermit(
                  Effect.gen(function* () {
                    const inFlight = cleanup.cleaningUpSerials.get(bootedId);
                    if (inFlight !== undefined) return { _tag: "wait" as const, cleanup: inFlight };
                    yield* acquireAdoption(cleanup, bootedId);
                    return { _tag: "adopted" as const };
                  }),
                ),
                (claim) =>
                  claim._tag === "wait"
                    ? Deferred.await(claim.cleanup).pipe(Effect.andThen(claimBootedAndFinalize))
                    : Effect.gen(function* () {
                        const bootedPlatform = openingDevice.platform;
                        const openingDeviceId = openingDevice.id;
                        if (fixedId) {
                          yield* publish((current) => ({
                            ...current,
                            devices: current.devices.map((entry) =>
                              entry.hostId === host.id && entry.id === openingDeviceId
                                ? { ...entry, booted: true }
                                : entry,
                            ),
                          }));
                          return yield* commitSession({ ...openingDevice, booted: true });
                        }
                        const locateBooted = (currentState: DeviceServiceState) => {
                          const status = currentState.hostStatuses[host.id];
                          // Retained entries predate the boot, so only a complete listing confirms the booted device.
                          return status?.incompletePlatforms?.includes(bootedPlatform)
                            ? undefined
                            : bootedPlatform === "android" &&
                                status?.androidDiscoveryIncomplete === true
                              ? findDevice(currentState, host.id, bootedId)
                              : (findDevice(currentState, host.id, bootedId) ??
                                findDevice(currentState, host.id, openingDeviceId));
                        };
                        state = yield* refresh(ready, { forceRefresh: false });
                        let listed = locateBooted(state);
                        if (!listed && ready.devices.listDevices) {
                          state = yield* refresh(ready, { forceRefresh: true });
                          listed = locateBooted(state);
                        }
                        if (!listed) {
                          return yield* missingAfterRefresh(
                            state,
                            host.id,
                            bootedId,
                            bootedPlatform,
                          );
                        }
                        // The hub can report success for an emulator that exits before it comes online,
                        // leaving only the stopped AVD entry, which has no stream to open.
                        if (!listed.booted) {
                          return yield* new DeviceBootError({
                            hostId: host.id,
                            deviceId: openingDevice.id,
                            reason: "launch_failed",
                            diagnostics: `${openingDevice.name} was not running after its boot finished.`,
                            cause: listed,
                          });
                        }
                        return yield* commitSession(listed);
                      }),
                (claim) =>
                  claim._tag === "adopted" ? releaseAdoption(cleanup, bootedId) : Effect.void,
              ),
            );
          return yield* claimBootedAndFinalize;
        }
        if (device.booted) {
          const bootedDevice = device;
          const outcome = yield* Effect.acquireUseRelease(
            lifecycleLock.withPermit(
              Effect.gen(function* () {
                const inFlight = cleanup.cleaningUpSerials.get(bootedDevice.id);
                if (inFlight !== undefined) return { _tag: "wait" as const, cleanup: inFlight };
                if ((cleanup.failedBootShutdownAt.get(bootedDevice.id) ?? 0) > refreshStartSeq) {
                  return { _tag: "retry" as const };
                }
                yield* acquireAdoption(cleanup, bootedDevice.id);
                return { _tag: "adopted" as const };
              }),
            ),
            (claim) =>
              claim._tag === "wait"
                ? Deferred.await(claim.cleanup).pipe(Effect.as(undefined))
                : claim._tag === "retry"
                  ? Effect.undefined
                  : ready.devices
                      .attach(bootedDevice)
                      .pipe(Effect.catch(orMissing), Effect.andThen(commitSession(bootedDevice))),
            (claim) =>
              claim._tag === "adopted" ? releaseAdoption(cleanup, bootedDevice.id) : Effect.void,
          );
          if (outcome === undefined) {
            retriedAfterCleanup = true;
            continue;
          }
          return outcome;
        }
        return yield* commitSession(device);
      }
    },
  );

  // Only a device that changes id or disappears when it stops needs listing again, and only the
  // Device panel reads the result, so the caller does not wait for it.
  const refreshAfterShutdown = (ready: DeviceReadiness, platform: DevicePlatform) =>
    keepsId(ready, platform)
      ? Effect.void
      : refresh(ready, { forceRefresh: true }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Device discovery unavailable after shutdown", { cause }),
          ),
          Effect.forkIn(serviceScope),
          Effect.asVoid,
        );

  const shutdownDevice = Effect.fn("DeviceService.shutdownDevice")(function* (
    ready: DeviceReadiness,
    deviceId: DeviceId,
    platform: DevicePlatform,
    ending?: ReadonlyArray<DeviceSession>,
  ) {
    const shutdown = ready.devices.shutdown({ id: deviceId, platform });
    const retire = publish((state) => ({
      ...state,
      sessions: ending
        ? state.sessions.filter((session) => !ending.includes(session))
        : state.sessions,
      devices: state.devices.map((device) =>
        device.hostId === ready.hostId && device.id === deviceId
          ? { ...device, booted: false }
          : device,
      ),
    }));
    yield* (ending ? shutdownWithLaunchers(ending, shutdown) : shutdown).pipe(
      Effect.onExitIf(Exit.isSuccess, () => Effect.asVoid(retire)),
    );
  });

  const close: DeviceService["Service"]["close"] = Effect.fn("DeviceService.close")(
    function* (input) {
      // Open publishes under the same lock; an old close must not release a reopened claim.
      const toRefresh = yield* lifecycleLock.withPermit(
        Effect.gen(function* () {
          const { state } = yield* SynchronizedRef.get(stateRef);
          const inScope = state.sessions.filter(
            (session) =>
              session.threadId === input.threadId &&
              (input.hostId === undefined || session.hostId === input.hostId),
          );
          const closing =
            input.deviceId === undefined ? inScope : sessionsOpenedBy(inScope, input.deviceId);
          if (input.shutdown && closing.length === 0)
            return yield* new DeviceOperationError({
              operation:
                "session lookup (no matching session in this thread, so no shutdown was attempted)",
              reason: "command_failed",
              cause: { hostId: input.hostId, deviceId: input.deviceId },
            });
          const ending = input.shutdown
            ? state.sessions.filter((session) =>
                closing.some(
                  (closed) =>
                    closed.hostId === session.hostId && closed.deviceId === session.deviceId,
                ),
              )
            : closing;
          const resolved: Array<{
            readonly session: DeviceSession;
            readonly ready: DeviceReadiness | null;
          }> = [];
          const remaining = state.sessions.filter((session) => !ending.includes(session));
          for (const session of ending) {
            const host = yield* resolveHost(session.hostId);
            const ready = yield* host.current;
            // A lost SSH tunnel does not establish that the remote daemon stopped.
            if (!ready && (yield* host.summary).kind === "ssh")
              return yield* new DeviceHostUnavailableError({
                hostId: session.hostId,
                hostLabel: host.label,
                reason: "Device host is reconnecting. Retry close after it reconnects.",
              });
            if (input.shutdown && !ready)
              return yield* new DeviceHostUnavailableError({
                hostId: session.hostId,
                hostLabel: host.label,
                reason: "Device host is not running. Reconnect before retrying close.",
              });
            resolved.push({ session, ready: ready ? { hostId: host.id, ...ready } : null });
          }
          for (const { session, ready } of resolved) {
            if (ready?.releaseAgentSession) {
              const name = yield* agentDeviceSession(
                session.threadId,
                session.hostId,
                session.deviceId,
              ).pipe(Effect.provideService(Digest.Digest, digest));
              yield* ready.releaseAgentSession(name, session.deviceId);
            }
          }
          const releasedSessions: Array<DeviceSession> = [];
          if (input.shutdown) {
            for (const session of closing) {
              const ready = yield* currentReadiness(session.hostId);
              if (!ready)
                return yield* new DeviceHostUnavailableError({
                  hostId: session.hostId,
                  reason: "Device host is not running. Reconnect before retrying close.",
                });
              const deviceSessions = ending.filter(
                (entry) => entry.hostId === session.hostId && entry.deviceId === session.deviceId,
              );
              yield* shutdownDevice(ready, session.deviceId, session.platform, deviceSessions);
              releasedSessions.push(session);
            }
          } else if (input.release !== false) {
            // Release a Farm lease automatically when the last thread closes it.
            const seen = new Set<string>();
            for (const session of closing) {
              const key = `${session.hostId}\u0000${session.deviceId}`;
              if (seen.has(key)) continue;
              seen.add(key);
              const stillHeld = remaining.some(
                (other) => other.hostId === session.hostId && other.deviceId === session.deviceId,
              );
              if (stillHeld) continue;
              const host = hosts.get(session.hostId);
              if (!host || (yield* host.summary).kind !== "farm") continue;
              const ready = yield* currentReadiness(session.hostId);
              if (!ready) continue;
              yield* shutdownDevice(ready, session.deviceId, session.platform);
              releasedSessions.push(session);
            }
          }
          if (!input.shutdown)
            yield* publish((current) => ({
              ...current,
              sessions: current.sessions.filter((session) => !ending.includes(session)),
            }));
          return releasedSessions;
        }),
      );
      if (toRefresh.length > 0)
        yield* Effect.forEach(
          toRefresh,
          (session) =>
            currentReadiness(session.hostId).pipe(
              Effect.flatMap((ready) =>
                ready ? refreshAfterShutdown(ready, session.platform) : Effect.void,
              ),
            ),
          { discard: true },
        );
    },
  );

  // Sessions retire before the power-off, while their agent-device sessions can still close the app;
  // agent-device keeps a claim whose app close fails.
  const shutdown: DeviceService["Service"]["shutdown"] = Effect.fn("DeviceService.shutdown")(
    function* (input) {
      const host = yield* resolveHost(input.hostId);
      yield* publish((current) => ({
        ...current,
        sessions: current.sessions.filter(
          (session) => !(session.hostId === host.id && session.deviceId === input.deviceId),
        ),
      }));
      const ready = yield* readiness(host.id);
      yield* shutdownDevice(ready, input.deviceId, input.platform);
      yield* refreshAfterShutdown(ready, input.platform);
    },
  );

  const screenshot: DeviceService["Service"]["screenshot"] = Effect.fn("DeviceService.screenshot")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      if (ready.devices.touchLease) yield* ready.devices.touchLease(device.id);
      const bytes = yield* ready.devices.screenshot(device);
      const png = extractPng(bytes);
      if (png === undefined) {
        return yield* new DeviceOperationError({
          operation: "screenshot",
          reason: "hub_rejected",
          cause: `The hub returned ${bytes.length} bytes without a complete PNG.`,
        });
      }
      return { device, png };
    },
  );

  const resolveDevice = Effect.fn("DeviceService.resolveDevice")(function* (
    hostId: DeviceHostId | undefined,
    deviceId: DeviceId,
  ) {
    const host = yield* resolveHost(hostId);
    const ready = yield* readiness(host.id);
    const { state } = yield* SynchronizedRef.get(stateRef);
    const device =
      findDevice(state, host.id, deviceId) ??
      findDevice(yield* refresh(ready, { forceRefresh: false }), host.id, deviceId) ??
      (ready.devices.listDevices
        ? findDevice(yield* refresh(ready, { forceRefresh: true }), host.id, deviceId)
        : undefined);
    if (!device) return yield* new DeviceNotFoundError({ hostId: host.id, deviceId });
    return { ready, device };
  });

  const detail: DeviceService["Service"]["detail"] = Effect.fn("DeviceService.detail")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      if (ready.devices.touchLease) yield* ready.devices.touchLease(device.id);
      const read = ready.devices.detail
        ? yield* ready.devices.detail(device)
        : yield* readDeviceDetail(ready, device.platform, device.id);
      return {
        hostId: ready.hostId,
        deviceId: device.id,
        settings: read.settings,
        foregroundApp: read.foregroundApp,
        readAt: DateTime.formatIso(yield* DateTime.now),
      };
    },
  );

  const action: DeviceService["Service"]["action"] = Effect.fn("DeviceService.action")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      if (ready.devices.touchLease) yield* ready.devices.touchLease(device.id);
      if (ready.devices.action) {
        yield* ready.devices.action(device, input);
      } else {
        yield* runDeviceAction(ready, device.platform, input);
      }
      return yield* detail({ hostId: ready.hostId, deviceId: device.id });
    },
  );

  const MAX_RETURNED_LOG_BYTES = 256 * 1024;
  const logs: DeviceService["Service"]["logs"] = Effect.fn("DeviceService.logs")(function* (input) {
    const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
    if (ready.devices.touchLease) yield* ready.devices.touchLease(device.id);
    const raw = ready.devices.logs
      ? yield* ready.devices.logs(device, { lines: input.lines, filter: input.filter })
      : yield* readHostDeviceLogs(ready.run, device.platform, device.id, {
          lines: input.lines,
          filter: input.filter,
        });
    const truncated = raw.length > MAX_RETURNED_LOG_BYTES;
    const text = truncated ? raw.slice(raw.length - MAX_RETURNED_LOG_BYTES) : raw;
    return {
      hostId: ready.hostId,
      deviceId: device.id,
      logs: text,
      ...(truncated ? { truncated: true } : {}),
    };
  });

  const installApp: DeviceService["Service"]["installApp"] = Effect.fn("DeviceService.installApp")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      if (ready.devices.touchLease) yield* ready.devices.touchLease(device.id);
      const installed = ready.devices.installApp
        ? yield* ready.devices.installApp(device, { path: input.path, appId: input.appId })
        : yield* installHostDeviceApp(ready.run, device.platform, device.id, {
            path: input.path,
            appId: input.appId,
          });
      return {
        hostId: ready.hostId,
        deviceId: device.id,
        path: input.path,
        ...(installed.appId ? { appId: installed.appId } : {}),
      };
    },
  );

  const iosDiag: DeviceService["Service"]["iosDiag"] = Effect.fn("DeviceService.iosDiag")(
    function* (input) {
      const { ready, device } = yield* resolveDevice(input.hostId, input.deviceId);
      if (device.platform !== "ios" || !ready.devices.iosDiag) {
        return yield* new DeviceActionUnavailableError({
          operation: `iosDiag:${input.op.op}`,
          platform: device.platform,
          reason: "unsupported",
        });
      }
      if (ready.devices.touchLease) yield* ready.devices.touchLease(device.id);
      const result = yield* ready.devices.iosDiag(device, input.op);
      return {
        hostId: ready.hostId,
        deviceId: device.id,
        bytes: result.bytes,
        contentType: result.contentType,
      };
    },
  );

  const touchLease: DeviceService["Service"]["touchLease"] = Effect.fn("DeviceService.touchLease")(
    function* (input) {
      const ready = yield* currentReadiness(input.hostId);
      if (ready?.devices.touchLease) {
        yield* ready.devices.touchLease(input.deviceId);
      }
    },
  );

  const sessionsForThread: DeviceService["Service"]["sessionsForThread"] = (threadId) =>
    SynchronizedRef.get(stateRef).pipe(
      Effect.map(({ state }) => state.sessions.filter((session) => session.threadId === threadId)),
    );

  const agentClaims: DeviceService["Service"]["agentClaims"] = Effect.fn(
    "DeviceService.agentClaims",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    return yield* Effect.filter(
      state.sessions.filter(
        (session) =>
          session.threadId !== input.threadId &&
          session.hostId === input.hostId &&
          session.deviceId === input.deviceId,
      ),
      (session) =>
        agentDeviceSession(session.threadId, session.hostId, session.deviceId).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.map((name) => agentSessions.has(name) && !hostSessionLaunchers.has(name)),
        ),
    );
  });

  const releaseIdleClaim: DeviceService["Service"]["releaseIdleClaim"] = Effect.fn(
    "DeviceService.releaseIdleClaim",
  )(function* (claim, idle) {
    return yield* lifecycleLock.withPermit(
      Effect.gen(function* () {
        const { state } = yield* SynchronizedRef.get(stateRef);
        // Identity, not thread/host/device: a reopened session is a new claim.
        if (!state.sessions.includes(claim)) return false;
        if (!(yield* idle)) return false;
        const host = yield* resolveHost(claim.hostId);
        const ready = yield* host.current;
        if (!ready && (yield* host.summary).kind === "ssh") return false;
        if (ready?.releaseAgentSession) {
          const name = yield* agentDeviceSession(claim.threadId, claim.hostId, claim.deviceId).pipe(
            Effect.provideService(Digest.Digest, digest),
          );
          yield* ready.releaseAgentSession(name, claim.deviceId);
        }
        yield* publish((current) => ({
          ...current,
          sessions: current.sessions.filter((session) => session !== claim),
        }));
        return true;
      }),
    );
  });

  const locate = <T extends { readonly hostId: DeviceHostId }>(
    state: DeviceServiceState,
    input: { readonly hostId?: DeviceHostId | undefined; readonly deviceId: DeviceId },
    matches: ReadonlyArray<T>,
  ): Effect.Effect<Option.Option<T>, DeviceHostAmbiguousError | DeviceOnOtherHostError> => {
    const named = (id: DeviceHostId) => namedHost(state, id);
    const onHost = matches.filter(
      (match) => input.hostId === undefined || match.hostId === input.hostId,
    );
    const hostIds = [...new Set(onHost.map((match) => match.hostId))];
    if (hostIds.length === 1) return Effect.succeedSome(onHost.at(-1)!);
    if (hostIds.length > 1) {
      return Effect.fail(
        new DeviceHostAmbiguousError({ deviceId: input.deviceId, hosts: hostIds.map(named) }),
      );
    }
    const elsewhere = [...new Set(matches.map((match) => match.hostId))];
    return input.hostId !== undefined && elsewhere.length > 0
      ? Effect.fail(
          new DeviceOnOtherHostError({
            deviceId: input.deviceId,
            host: named(input.hostId),
            hosts: elsewhere.map(named),
          }),
        )
      : Effect.succeedNone;
  };

  const locateDevice: DeviceService["Service"]["locateDevice"] = Effect.fn(
    "DeviceService.locateDevice",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    const byId = state.devices.filter((device) => device.id === input.deviceId);
    if (byId.some((device) => input.hostId === undefined || device.hostId === input.hostId)) {
      return yield* locate(state, input, byId);
    }
    const scopeHosts =
      input.hostId === undefined ? state.hosts.map((host) => host.id) : [input.hostId];
    const failed = scopeHosts.flatMap((id) => {
      const failure = failedListings.get(id);
      return failure !== undefined ? [{ ...namedHost(state, id), failure }] : [];
    });
    // A shut-down AVD is listed by its name and a running one by its adb serial.
    const byAvdName = failed.some(({ failure }) => failure.androidIncomplete)
      ? []
      : state.devices.filter(
          (device) =>
            device.platform === "android" &&
            !device.physical &&
            device.booted &&
            device.name === input.deviceId,
        );
    const avdInScope = byAvdName.filter(
      (device) => input.hostId === undefined || device.hostId === input.hostId,
    );
    if (avdInScope.length > 0) {
      const located = yield* locate(state, input, avdInScope);
      // Several emulators running one AVD: its name picks none of them.
      return Option.filter(
        located,
        (device) => avdInScope.filter((other) => other.hostId === device.hostId).length === 1,
      );
    }
    // A failed or incomplete refresh keeps the previous devices, so the device may be there unlisted.
    if (failed.length > 0) {
      return yield* new DeviceListFailedError({
        deviceId: input.deviceId,
        hosts: failed.map(({ id, label, failure }) => ({ id, label, detail: failure.detail })),
      });
    }
    return yield* locate(state, input, [...byId, ...byAvdName]);
  });

  const locateSession: DeviceService["Service"]["locateSession"] = Effect.fn(
    "DeviceService.locateSession",
  )(function* (input) {
    const { state } = yield* SynchronizedRef.get(stateRef);
    const sessions = state.sessions.filter((session) => session.threadId === input.threadId);
    const scoped =
      input.hostId === undefined
        ? sessions
        : sessions.filter((session) => session.hostId === input.hostId);
    const matched = sessionsOpenedBy(scoped, input.deviceId);
    if (matched.length > 0 || scoped.some((session) => session.openedAs === input.deviceId)) {
      return yield* locate(state, input, matched);
    }
    // An AVD opened by serial still answers to its AVD name.
    const byAvdName = scoped.filter((session) =>
      state.devices.some(
        (device) =>
          device.hostId === session.hostId &&
          device.id === session.deviceId &&
          device.platform === "android" &&
          !device.physical &&
          device.name === input.deviceId,
      ),
    );
    if (byAvdName.length > 0 || input.hostId === undefined) {
      return yield* locate(state, input, byAvdName);
    }
    return yield* locate(state, input, sessionsOpenedBy(sessions, input.deviceId));
  });

  /** The daemon that reaches a device, before any CLI config is written for it. */
  const resolveAgent = Effect.fn("DeviceService.resolveAgent")(function* <A>(
    input: { readonly hostId: DeviceHostId; readonly deviceId: DeviceId },
    use: (resolved: {
      readonly host: DeviceHost.DeviceHost["Service"];
      readonly endpoint: DeviceHost.AgentDaemonEndpoint & {
        readonly stateDir?: string | undefined;
      };
      /** Set for hosts with a daemon per device, whose CLI config is per device. */
      readonly configDeviceId: DeviceId | undefined;
      readonly agentDeviceId: string | null;
      readonly boundSession: string | undefined;
      readonly installDirectory: string | undefined;
    }) => Effect.Effect<A, DeviceError>,
  ) {
    const host = yield* resolveHost(input.hostId);
    const ready = yield* agentReadinessIfSupported(input.hostId);
    if (!ready)
      return yield* new DeviceHostUnavailableError({
        hostId: host.id,
        hostLabel: host.label,
        reason:
          "Agent device access requires enabled device support, agent access, and an available simulator platform on this host.",
      });
    return yield* lifecycleLock.withPermit(
      Effect.gen(function* () {
        if (hosts.get(host.id) !== host)
          return yield* new DeviceHostUnavailableError({
            hostId: host.id,
            hostLabel: host.label,
            reason: "Host configuration changed. Retry the operation.",
          });
        if (ready.devices.agentEndpoint) {
          const endpoint = yield* ready.devices.agentEndpoint(input.deviceId);
          return yield* use({
            host,
            endpoint,
            configDeviceId: input.deviceId,
            agentDeviceId: endpoint.agentDeviceId,
            boundSession: endpoint.session,
            installDirectory: endpoint.installDirectory,
          });
        }
        if (!ready.agentDevice)
          return yield* new DeviceHostUnavailableError({
            hostId: host.id,
            hostLabel: host.label,
            reason: "This host has no agent-device daemon.",
          });
        return yield* use({
          host,
          endpoint: ready.agentDevice,
          configDeviceId: undefined,
          agentDeviceId: input.deviceId,
          boundSession: undefined,
          installDirectory: undefined,
        });
      }),
    );
  });

  // Sessions live in memory, so this removes every launcher a previous run left behind.
  yield* pruneLaunchers;

  return {
    ...DeviceService.of({
      testHost,
      updateTool: Effect.fn("DeviceService.updateTool")(function (tool) {
        return lifecycleLock.withPermit(
          Effect.gen(function* () {
            if (!installTool)
              return yield* new DeviceOperationError({
                operation: "update device tool",
                reason: "request_failed",
                cause: new Error("Tool installation is unavailable in this device service."),
              });
            yield* installTool(tool);
            return yield* inspect;
          }),
        );
      }),
      retryHost,
      reconcileEndedDevices,
      inspect,
      easAccount: Effect.fn("DeviceService.easAccount")(function () {
        return Effect.fail(
          new DeviceEasAccountError({
            reason: "Expo accounts are unavailable in this device service.",
          }),
        );
      }),
      farmIdentity: Effect.fn("DeviceService.farmIdentity")(function () {
        return Effect.fail(
          new DeviceFarmIdentityError({
            reason: "Device Farm hosts are unavailable in this device service.",
          }),
        );
      }),
      farmDiscover: Effect.succeed({ hubs: [] }),
      agentTarget: Effect.fn("DeviceService.agentTarget")(function* (input) {
        const { configPath, agentDeviceId, boundSession, installDirectory } = yield* resolveAgent(
          input,
          (resolved) =>
            configureAgent(input.hostId, resolved.endpoint, resolved.configDeviceId).pipe(
              Effect.map((configPath) => ({ ...resolved, configPath })),
            ),
        );
        const ownSession = yield* agentDeviceSession(
          input.threadId,
          input.hostId,
          input.deviceId,
        ).pipe(Effect.provideService(Digest.Digest, digest));
        if (boundSession) hostSessionLaunchers.add(ownSession);
        const session = boundSession ?? ownSession;
        return {
          agentDeviceId,
          session,
          args: ["--config", configPath, "--session", session],
          installDirectory,
        };
      }),
      agentBinding: Effect.fn("DeviceService.agentBinding")(function* (input) {
        const resolved = yield* resolveAgent(input, Effect.succeed);
        const ownSession = yield* agentDeviceSession(
          input.threadId,
          input.hostId,
          input.deviceId,
        ).pipe(Effect.provideService(Digest.Digest, digest));
        // Keyed by the thread's own session even on a shared lease, so prune retires it with
        // the thread's device session rather than at once.
        const platform = yield* launcherLock.withPermit(
          Effect.gen(function* () {
            const { state } = yield* SynchronizedRef.get(stateRef);
            const live = state.sessions.find(
              (session) =>
                session.threadId === input.threadId &&
                session.hostId === input.hostId &&
                session.deviceId === input.deviceId,
            );
            if (!live)
              return yield* new DeviceNotFoundError({
                hostId: input.hostId,
                deviceId: input.deviceId,
              });
            if (!agentSessions.get(ownSession)) agentSessions.set(ownSession, null);
            if (resolved.boundSession) hostSessionLaunchers.add(ownSession);
            return live.platform;
          }),
        );
        return {
          baseUrl: resolved.endpoint.baseUrl,
          token: resolved.endpoint.token,
          agentDeviceId: resolved.agentDeviceId,
          session: resolved.boundSession ?? ownSession,
          platform,
          hostKind: (yield* resolved.host.summary).kind,
          ...(resolved.endpoint.stateDir === undefined
            ? {}
            : { stateDir: resolved.endpoint.stateDir }),
          ...(resolved.installDirectory === undefined
            ? {}
            : { installDirectory: resolved.installDirectory }),
        };
      }),
      agentLauncher: Effect.fn("DeviceService.agentLauncher")(function* ({
        targetArgs,
        ...target
      }) {
        if (!launchers)
          return yield* new DeviceHostUnavailableError({
            hostId: target.hostId,
            reason: "Agent launchers are unavailable in this device service.",
          });
        const session = yield* agentDeviceSession(
          target.threadId,
          target.hostId,
          target.deviceId,
        ).pipe(Effect.provideService(Digest.Digest, digest));
        return yield* launcherLock.withPermit(
          Effect.gen(function* () {
            const { state } = yield* SynchronizedRef.get(stateRef);
            if (
              !state.sessions.some(
                (live) =>
                  live.threadId === target.threadId &&
                  live.hostId === target.hostId &&
                  live.deviceId === target.deviceId,
              )
            )
              return Option.none();
            const allowInsecureTransport =
              state.hosts.find((host) => host.id === target.hostId)?.kind === "farm";
            const launcher = yield* launchers.bind({
              session,
              targetArgs,
              ...(allowInsecureTransport ? { allowInsecureTransport: true } : {}),
            });
            agentSessions.set(session, {
              launcher,
              hostId: target.hostId,
              deviceId: target.deviceId,
            });
            return Option.some(launcher);
          }),
        );
      }),
      state: SynchronizedRef.get(stateRef).pipe(Effect.map(({ state }) => state)),
      subscribe: PubSub.subscribe(statePubSub),
      configure,
      list,
      listHost,
      open,
      close,
      stopLocalHelpers: lifecycleLock.withPermit(
        hosts.get(LOCAL_DEVICE_HOST_ID)?.stop ?? Effect.void,
      ),
      shutdown,
      detail,
      action,
      screenshot,
      logs,
      installApp,
      iosDiag,
      touchLease,
      locateDevice,
      locateSession,
      readiness,
      readinessIfSupported,
      agentReadinessIfSupported,
      currentReadiness,
      sessionsForThread,
      agentClaims,
      releaseIdleClaim,
    }),
    setHostStatus,
    syncSettings,
    withLifecycleLock: lifecycleLock.withPermit,
    refreshHost: (hostId: DeviceHostId) =>
      currentReadiness(hostId).pipe(
        Effect.flatMap((ready) =>
          ready ? refresh(ready, { forceRefresh: true }).pipe(Effect.asVoid) : Effect.void,
        ),
        Effect.ignore,
      ),
    refreshHosts: Effect.gen(function* () {
      const summaries = yield* Effect.forEach(hosts.values(), (host) => host.summary);
      const unchanged = (id: DeviceHostId) =>
        hosts.has(id) && hosts.get(id) === publishedHosts.get(id);
      for (const id of failedListings.keys()) {
        if (!unchanged(id)) failedListings.delete(id);
      }
      for (const id of listingRevisions.keys()) {
        if (!unchanged(id)) listingRevisions.delete(id);
      }
      for (const id of publishedListingStarts.keys()) {
        if (!unchanged(id)) publishedListingStarts.delete(id);
      }
      for (const id of discoveryDetails.keys()) {
        if (!unchanged(id)) discoveryDetails.delete(id);
      }
      const changedIds = [...publishedHosts.keys()].filter((id) => !unchanged(id));
      yield* publish((state) => ({
        ...state,
        hosts: summaries,
        hostStatuses: Object.fromEntries(
          Object.entries(state.hostStatuses).filter(([id]) => unchanged(id)),
        ),
        devices: state.devices.filter((device) => unchanged(device.hostId)),
        sessions: state.sessions.filter((session) => unchanged(session.hostId)),
      }));
      publishedHosts = new Map(hosts);
      for (const id of changedIds) {
        yield* FiberMap.remove(reconcileFibers, id);
      }
    }),
  };
});

/** @public */
/** @public */
export const make = Effect.gen(function* () {
  const localHost = yield* DeviceHost.DeviceHost;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scope = yield* Scope.Scope;
  const hosts = new Map<DeviceHostId, DeviceHost.DeviceHost["Service"]>([
    [localHost.id, localHost],
  ]);
  const digest = yield* Digest.Digest;
  const configPath = (hostId: DeviceHostId, deviceId?: DeviceId) =>
    agentDeviceConfigPath(config.stateDir, hostId, path, deviceId).pipe(
      Effect.provideService(Digest.Digest, digest),
    );
  const configureAgent = Effect.fn("DeviceService.configureAgent")(
    function* (
      hostId: DeviceHostId,
      endpoint: DeviceHost.AgentDaemonEndpoint & { readonly stateDir?: string | undefined },
      deviceId?: DeviceId,
    ) {
      const file = yield* configPath(hostId, deviceId);
      yield* writeAgentDeviceConfig(config.stateDir, file, endpoint);
      return file;
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.mapError(
      (cause) =>
        new DeviceOperationError({
          operation: "configure agent",
          reason: "settings_failed",
          cause,
        }),
    ),
  );
  const agentCli = resolveNodeExecutable("Device automation").pipe(
    Effect.andThen(ensureAgentDevice(config.baseDir)),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.map((tool) => tool.entryPath),
    Effect.mapError((error) =>
      error._tag === "NodeRuntimeUnavailableError"
        ? new DeviceHostUnavailableError({
            hostId: LOCAL_DEVICE_HOST_ID,
            hostLabel: LOCAL_DEVICE_HOST_LABEL,
            reason: nodeRuntimeUnavailableMessage("Device automation"),
            cause: error,
          })
        : new DeviceOperationError({
            operation: "install agent CLI",
            reason: "command_failed",
            cause: error,
          }),
    ),
  );
  const launchers: AgentDeviceLaunchers = {
    bind: Effect.fn("DeviceService.bindLauncher")(
      function* (input) {
        const entryPath = yield* agentCli;
        // The unbound launcher stays current for agents that still call it with flags.
        yield* ensureAgentDeviceShim({ entryPath, stateDir: config.stateDir });
        return yield* bindAgentDeviceLauncher({ entryPath, stateDir: config.stateDir, ...input });
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchTags({
        NodeRuntimeUnavailableError: (cause) =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: LOCAL_DEVICE_HOST_ID,
              hostLabel: LOCAL_DEVICE_HOST_LABEL,
              reason: nodeRuntimeUnavailableMessage("Device automation"),
              cause,
            }),
          ),
        PlatformError: (cause) =>
          Effect.fail(
            new DeviceHostUnavailableError({
              hostId: LOCAL_DEVICE_HOST_ID,
              hostLabel: LOCAL_DEVICE_HOST_LABEL,
              reason: "Could not prepare the agent-device launcher.",
              cause,
            }),
          ),
      }),
    ),
    prune: (live) =>
      pruneAgentDeviceLaunchers({ stateDir: config.stateDir, live }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
    // Best effort: an unreachable host fails fast in the launcher's connection check, and the
    // launcher goes either way. Only a failed or timed-out close can leave the device claimed.
    release: (launcher) =>
      resolveNodeExecutable("Device automation").pipe(
        Effect.flatMap((node) =>
          runner.run({
            command: node,
            args: [path.join(path.dirname(launcher), "agent-device-launcher.mjs"), "close"],
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            timeout: "15 seconds",
            timeoutBehavior: "timedOutResult",
          }),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.flatMap((result) => {
          const outcome = agentDeviceCloseOutcome(result);
          return outcome === "failed" || outcome === "timed-out"
            ? Effect.logWarning("Could not end the agent-device session", {
                launcher,
                outcome,
                stderr: result.stderr.slice(-500),
              })
            : Effect.void;
        }),
        Effect.tapError((cause) =>
          Effect.logWarning("Could not end the agent-device session", { launcher, cause }),
        ),
        Effect.ignore,
      ),
  };
  const probeContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.probe>>>();
  const localTargetContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof isLocalSshDeviceHost>>>();
  const service = yield* makeWithHosts(
    hosts,
    (host) =>
      Effect.gen(function* () {
        if (yield* isLocalSshDeviceHost(host).pipe(Effect.provide(localTargetContext))) {
          return yield* localHost.summary;
        }
        return yield* SshDeviceHost.probe(host).pipe(Effect.provide(probeContext));
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "DeviceHostError" &&
          (isSshCommandError(error.cause) ||
            SshDeviceHost.isSshConnectError(error.cause) ||
            SshDeviceHost.isSshWindowsHostError(error.cause))
            ? new DeviceHostUnavailableError({
                hostId: host.id,
                hostLabel: host.label,
                reason: sshProbeFailureMessage(error),
                cause: error,
              })
            : new DeviceOperationError({
                operation: "probe host",
                reason: "request_failed",
                cause: error,
              }),
        ),
      ),
    configureAgent,
    (tool) =>
      (tool === "hub" ? ensureDeviceHub(config.baseDir) : ensureAgentDevice(config.baseDir)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation: "update device tool",
              reason: "command_failed",
              ...(cause.reason === "npm_not_found" ? { packageManagerMissing: true } : {}),
              // npm's stderr can carry registry credentials; expose only the reason and exit code.
              ...(cause.exitCode !== undefined ? { exitCode: cause.exitCode } : {}),
              cause,
            }),
        ),
      ),
    launchers,
    scope,
  );
  const hostContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof SshDeviceHost.make>>>();
  const secrets = yield* SecretResolver.SecretResolver;
  const easContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof EasDeviceHost.make>>>();
  const farmContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof FarmDeviceHost.make>>>();
  const makeFarmRefreshScheduler = (
    hostId: DeviceHostId,
    hostScope: Scope.Scope,
  ): Effect.Effect<void> => {
    let pending = false;
    let dirty = false;
    return Effect.suspend(() => {
      if (pending) {
        dirty = true;
        return Effect.void;
      }
      pending = true;
      const runLoop: Effect.Effect<void> = Effect.gen(function* () {
        while (true) {
          dirty = false;
          yield* Effect.sleep("250 millis");
          yield* service.refreshHost(hostId);
          if (!dirty) break;
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            pending = false;
            dirty = false;
          }),
        ),
      );
      return Effect.forkIn(runLoop, hostScope).pipe(Effect.asVoid);
    });
  };
  const configured = new Map<string, { config: DeviceHostConfig; scope: Scope.Closeable }>();
  const unchanged = (current: DeviceHostConfig, previous: DeviceHostConfig) =>
    current.kind === "ssh" && previous.kind === "ssh"
      ? current.label === previous.label &&
        current.target === previous.target &&
        current.port === previous.port &&
        current.identityFile === previous.identityFile
      : JSON.stringify(current) === JSON.stringify(previous);
  const reconcile = Effect.fn("DeviceService.reconcile")(function* (
    configuredHosts: ReadonlyArray<DeviceHostConfig>,
  ) {
    const next = yield* remoteSshDeviceHosts(configuredHosts).pipe(
      Effect.provide(localTargetContext),
    );
    const removed = yield* service.withLifecycleLock(
      Effect.gen(function* () {
        const removed: Array<{ id: string; scope: Scope.Closeable }> = [];
        for (const [id, previous] of configured) {
          if (next.some((host) => host.id === id && unchanged(host, previous.config))) continue;
          hosts.delete(id);
          configured.delete(id);
          removed.push({ id, scope: previous.scope });
        }
        if (removed.length > 0) yield* service.refreshHosts;
        return removed;
      }),
    );
    // Stop old writers before deleting config files or publishing replacements, without blocking healthy hosts.
    yield* Effect.forEach(
      removed,
      ({ id, scope }) =>
        Effect.gen(function* () {
          yield* Scope.close(scope, Exit.void);
          yield* fs.remove(yield* configPath(id), { force: true }).pipe(Effect.ignore);
        }),
      { concurrency: 4, discard: true },
    );
    yield* service.withLifecycleLock(
      Effect.gen(function* () {
        let added = false;
        for (const host of next) {
          if (configured.has(host.id)) continue;
          added = true;
          const hostScope = yield* Scope.fork(scope);
          if (host.kind === "farm") {
            // Closing this scope releases the host's leases back to the farm.
            const instance = yield* FarmDeviceHost.make(
              host,
              settings.getSettings.pipe(
                Effect.map((current) =>
                  current.farmDeviceHosts.find((saved) => saved.id === host.id),
                ),
              ),
              makeFarmRefreshScheduler(host.id, hostScope),
            ).pipe(Effect.provideService(Scope.Scope, hostScope), Effect.provide(farmContext));
            hosts.set(host.id, instance);
            configured.set(host.id, { config: host, scope: hostScope });
            // Probe now so hub status, platforms, and agent counts show in Settings before opening.
            if ((yield* settings.getSettings).enableDeviceSupport)
              yield* instance
                .platformAvailability("ios")
                .pipe(
                  Effect.andThen(service.withLifecycleLock(service.refreshHosts)),
                  Effect.forkIn(hostScope),
                );
            continue;
          }
          if (host.kind === "eas") {
            // Closing this scope stops the host's running sessions, so a changed
            // limit or token never leaves a billed session behind.
            const instance = yield* EasDeviceHost.make(host).pipe(
              Effect.provideService(Scope.Scope, hostScope),
              Effect.provide(easContext),
            );
            hosts.set(host.id, instance);
            configured.set(host.id, { config: host, scope: hostScope });
            continue;
          }
          const instance = yield* SshDeviceHost.make(
            host,
            (ready) =>
              (ready.agentDevice
                ? configureAgent(host.id, ready.agentDevice).pipe(Effect.asVoid)
                : Effect.void
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new DeviceHost.DeviceHostError({
                      hostId: host.id,
                      step: "configuring agent access",
                      cause: error,
                    }),
                ),
              ),
            (status, detail) =>
              service
                .setHostStatus(host.id, { status, ...(detail ? { detail } : {}) })
                .pipe(Effect.asVoid),
          ).pipe(Effect.provideService(Scope.Scope, hostScope), Effect.provide(hostContext));
          hosts.set(host.id, instance);
          configured.set(host.id, { config: host, scope: hostScope });
        }
        // Refresh again after removed scopes closed so a late status write from an old host cannot linger.
        if (added || removed.length > 0) yield* service.refreshHosts;
      }),
    );
  });
  const changes = yield* settings.subscribeChanges;
  // Each kind has its own settings list; an id two lists share stays the first one's.
  const configuredHosts = (value: {
    readonly deviceHosts: ReadonlyArray<SshDeviceHostConfig>;
    readonly easDeviceHosts: ReadonlyArray<EasDeviceHostConfig>;
    readonly farmDeviceHosts: ReadonlyArray<FarmDeviceHostConfig>;
  }): ReadonlyArray<DeviceHostConfig> => {
    const hosts: Array<DeviceHostConfig> = [...value.deviceHosts];
    for (const host of [...value.easDeviceHosts, ...value.farmDeviceHosts]) {
      if (!hosts.some((existing) => existing.id === host.id)) hosts.push(host);
    }
    return hosts;
  };
  yield* reconcile(configuredHosts(yield* settings.getSettings));
  yield* changes.pipe(
    Stream.runForEach((value) =>
      service.syncSettings.pipe(Effect.ignore, Effect.andThen(reconcile(configuredHosts(value)))),
    ),
    Effect.forkIn(scope),
  );
  yield* Effect.addFinalizer(() =>
    Effect.forEach(configured.values(), (value) => Scope.close(value.scope, Exit.void), {
      discard: true,
      concurrency: 4,
    }),
  );
  const easAccount: DeviceService["Service"]["easAccount"] = Effect.fn("DeviceService.easAccount")(
    function* (input) {
      const saved =
        input.hostId === undefined
          ? ""
          : ((yield* settings.getSettings).easDeviceHosts.find((host) => host.id === input.hostId)
              ?.accessToken ?? "");
      const credential = yield* EasDeviceHost.resolveSavedExpoCredential(
        secrets,
        input.accessToken ?? saved,
      );
      const viewer = yield* makeExpoApi(yield* HttpClient.HttpClient, credential).viewer;
      return { signedInAs: viewer.name, credentialSource: credential.source, apps: viewer.apps };
    },
    Effect.provide(easContext),
    // Only bounded text reaches the browser: the credential errors' own
    // guidance, or a category for what Expo answered, never Expo's text.
    Effect.mapError(
      (cause) =>
        new DeviceEasAccountError({
          reason:
            cause._tag === "ExpoApiError"
              ? cause.status === 401 || cause.status === 403
                ? `Expo rejected the credential (HTTP ${cause.status}).`
                : cause.rejected
                  ? "Expo refused the account check."
                  : "Could not complete the Expo account check."
              : cause.message,
        }),
    ),
  );

  const farmIdentity: DeviceService["Service"]["farmIdentity"] = Effect.fn(
    "DeviceService.farmIdentity",
  )(
    function* (input) {
      const environment = yield* HostProcess.Environment;
      const hubUrl =
        FarmDeviceHost.normalizeHubUrl(input.hubUrl) ??
        (yield* FarmDeviceHost.defaultFarmHubUrl(environment));
      if (!hubUrl) {
        return yield* new DeviceFarmIdentityError({
          reason:
            "Enter a Device Farm hub URL, or configure one with the farm CLI on this machine.",
        });
      }
      const savedHost =
        input.hostId === undefined
          ? undefined
          : (yield* settings.getSettings).farmDeviceHosts.find((host) => host.id === input.hostId);
      const resolved = input.token
        ? {
            token: input.token,
            source: "entered" as const,
          }
        : yield* FarmDeviceHost.resolveFarmToken(hubUrl, savedHost, environment);
      const source = resolved?.source ?? ("none" as const);
      const identity = yield* FarmDeviceHost.farmIdentity(hubUrl, resolved?.token ?? null).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceFarmIdentityError({
              reason: FarmDeviceHost.describeHubFailure(
                cause,
                hubUrl,
                source === "env" || source === "config" || source === "local"
                  ? "this machine"
                  : "this environment",
                resolved !== null,
              ),
            }),
        ),
      );
      return { ...identity, tokenSource: source };
    },
    Effect.catchTags({
      ServerSettingsError: () =>
        Effect.fail(new DeviceFarmIdentityError({ reason: "Could not read the saved token." })),
    }),
    Effect.provide(farmContext),
  );

  const farmDiscover: DeviceService["Service"]["farmDiscover"] = Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    return yield* FarmDeviceHost.discoverFarmHubs(environment);
  }).pipe(Effect.withSpan("DeviceService.farmDiscover"), Effect.provide(farmContext));

  return {
    ...service,
    easAccount,
    farmIdentity,
    farmDiscover,
  };
});

export const layer = Layer.effect(DeviceService, make).pipe(
  Layer.provide(LocalDeviceHost.layer),
  Layer.provide(SecretResolverLayer.layer),
);

export const stateStream = (service: DeviceService["Service"]): Stream.Stream<DeviceServiceState> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading so no change is lost.
      const subscription = yield* service.subscribe;
      const initial = yield* service.state;
      return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
    }),
  ).pipe(Stream.scoped);
