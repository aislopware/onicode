import type { Platform } from "@onicode/devicefarm-contracts/domain";
import type { LeaseView } from "@onicode/devicefarm-contracts/views";
import { CommandRunner } from "@onicode/devicefarm-core/agent";
import {
  ConfigStore,
  FarmClient,
  LocalDaemon,
  Passthrough,
  ResolveTarget,
  type ServiceInstall,
  Url,
} from "@onicode/devicefarm-core/client";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import type { GlobalCliFlags, RunSelectorFlags } from "./argv.ts";
import { FarmCliError } from "./format.ts";

interface FarmProcessInfoShape {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  readonly selfCommand: ServiceInstall.ServiceCommandSpec;
}

export class FarmProcessInfo extends Context.Service<FarmProcessInfo, FarmProcessInfoShape>()(
  "@onicode/farm/runtime/FarmProcessInfo",
) {}

const isBunVirtualEntry = (entry: string | undefined): boolean =>
  entry !== undefined && (entry.startsWith("/$bunfs/") || /^[A-Za-z]:[/\\]~BUN[/\\]/.test(entry));

const readProcessInfo = (): FarmProcessInfoShape => {
  const env: Readonly<Record<string, string | undefined>> = { ...process.env };
  const pid = process.pid;
  // oxlint-disable-next-line onicode/no-global-process-runtime -- CLI root captures platform once for local daemon config
  const platform = process.platform;
  const executable = process.execPath;
  const entry = process.argv[1];
  const isCompiled = import.meta.url.startsWith("file:///$bunfs/") || isBunVirtualEntry(entry);
  const prefixArgs = !isCompiled && entry !== undefined ? [entry] : [];
  return {
    env,
    pid,
    platform,
    selfCommand: { executable, prefixArgs },
  };
};

const FarmProcessInfoLayer = Layer.sync(FarmProcessInfo, readProcessInfo);

const coreServicesLayer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer);

export const baseRuntimeLayer = Layer.mergeAll(
  coreServicesLayer,
  ConfigStore.layer.pipe(Layer.provide(coreServicesLayer)),
  LocalDaemon.layer.pipe(Layer.provide(coreServicesLayer)),
  CommandRunner.layerReal.pipe(Layer.provide(coreServicesLayer)),
  FarmProcessInfoLayer,
  Layer.succeed(Logger.LogToStderr, true),
);

const resolveHubConnection = Effect.fn("Runtime.resolveHubConnection")(function* (
  flags: GlobalCliFlags,
) {
  const target = yield* ResolveTarget.resolveTarget({
    hubFlag: flags.hub,
    profileFlag: flags.profile,
    tokenFlag: flags.token,
    localFlag: flags.local,
  });

  if (target.useLocal) {
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const info = yield* FarmProcessInfo;
    const paths = yield* localDaemon.paths();
    if (flags.noAutoStart) {
      const status = yield* localDaemon.status(paths);
      if (!status.running || status.hub_url === undefined) {
        return yield* new FarmCliError({
          code: "LOCAL_DAEMON_STOPPED",
          reason: "local farm daemon is not running (--no-auto-start was specified)",
          exitCode: 16,
          hint: "start it with 'farm daemon start' or omit --no-auto-start",
        });
      }
      const fs = yield* FileSystem.FileSystem;
      const fileToken = yield* fs.readFileString(paths.tokenFile).pipe(
        Effect.map((s) => Url.nonEmptyTrimmed(s)),
        Effect.orElseSucceed(() => undefined),
      );
      return {
        hubUrl: status.hub_url,
        token: flags.token ?? target.token ?? fileToken,
        name: "local",
        source: "local",
        useLocal: true,
      };
    }
    const ensured = yield* localDaemon.ensureStarted(paths, {
      spawnCommand: info.selfCommand,
    });
    return {
      hubUrl: ensured.hubUrl,
      token: Url.nonEmptyTrimmed(flags.token) ?? ensured.token,
      name: "local",
      source: "local",
      useLocal: true,
    };
  }

  if (target.url === undefined) {
    return yield* new FarmCliError({
      code: "CONFIG_ERROR",
      reason: "no hub URL configured",
      exitCode: 2,
      hint: "pass --hub <url>, run 'farm join <url>', or use '--local'",
    });
  }

  return {
    hubUrl: target.url,
    token: target.token,
    name: target.name,
    source: target.source,
    useLocal: false,
  };
});

export const makeResolvedClient = Effect.fn("Runtime.makeResolvedClient")(function* (
  flags: GlobalCliFlags,
) {
  const connection = yield* resolveHubConnection(flags);
  const client = yield* FarmClient.makeFarmClient({
    baseUrl: connection.hubUrl,
    token: connection.token,
  });
  return { client, connection };
});

export const tryResolveOptionalClient = Effect.fn("Runtime.tryResolveOptionalClient")(function* (
  flags: GlobalCliFlags,
) {
  const target = yield* ResolveTarget.resolveTarget({
    hubFlag: flags.hub,
    profileFlag: flags.profile,
    tokenFlag: flags.token,
    localFlag: flags.local,
  }).pipe(Effect.orElseSucceed(() => undefined));

  if (target === undefined) return undefined;
  let url = target.url;
  let token = target.token;

  if (target.useLocal) {
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths();
    const status = yield* localDaemon.status(paths);
    if (!status.running || status.hub_url === undefined) return undefined;
    url = status.hub_url;
    if (token === undefined) {
      const fs = yield* FileSystem.FileSystem;
      token = yield* fs.readFileString(paths.tokenFile).pipe(
        Effect.map((s) => Url.nonEmptyTrimmed(s)),
        Effect.orElseSucceed(() => undefined),
      );
    }
  }

  if (url === undefined) return undefined;
  return yield* FarmClient.makeFarmClient({ baseUrl: url, token }).pipe(
    Effect.orElseSucceed(() => undefined),
  );
});

export const resolveActiveLease = Effect.fn("Runtime.resolveActiveLease")(function* (
  client: FarmClient.FarmClientShape,
  options: {
    readonly leaseId?: string | undefined;
    readonly deviceId?: string | undefined;
    readonly platform?: Platform | undefined;
  },
) {
  const info = yield* FarmProcessInfo;
  const explicitLease = Url.nonEmptyTrimmed(options.leaseId);
  if (explicitLease !== undefined) {
    const lease = yield* client.getLease(explicitLease);
    if (options.platform !== undefined && lease.platform !== options.platform) {
      return yield* new FarmCliError({
        code: "PLATFORM_MISMATCH",
        reason: `lease ${lease.id} is for ${lease.platform}, expected ${options.platform}`,
        exitCode: 2,
      });
    }
    return lease;
  }

  const explicitDevice = Url.nonEmptyTrimmed(options.deviceId);
  if (explicitDevice !== undefined) {
    const active = yield* client.leases({ device: explicitDevice });
    const filtered =
      options.platform !== undefined
        ? active.filter((l) => l.platform === options.platform && l.ended_at === null)
        : active.filter((l) => l.ended_at === null);
    if (filtered.length === 1) return filtered[0]!;
    if (filtered.length === 0) {
      return yield* new FarmCliError({
        code: "NO_ACTIVE_LEASE",
        reason: `no active lease found for device '${explicitDevice}'`,
        exitCode: 10,
        hint: `acquire one first with 'farm lease --device ${explicitDevice}'`,
      });
    }
    return yield* new FarmCliError({
      code: "AMBIGUOUS_LEASE",
      reason: `multiple active leases match device '${explicitDevice}': ${filtered.map((l) => l.id).join(", ")}`,
      exitCode: 2,
      hint: "pass --lease <id> to select one",
    });
  }

  const envLease = Url.nonEmptyTrimmed(info.env.FARM_LEASE);
  if (envLease !== undefined) {
    const lease = yield* client.getLease(envLease);
    if (options.platform !== undefined && lease.platform !== options.platform) {
      return yield* new FarmCliError({
        code: "PLATFORM_MISMATCH",
        reason: `FARM_LEASE (${lease.id}) is for ${lease.platform}, expected ${options.platform}`,
        exitCode: 2,
      });
    }
    return lease;
  }

  const active = yield* client.leases();
  const candidates = active.filter(
    (l) =>
      l.ended_at === null && (options.platform === undefined || l.platform === options.platform),
  );
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length === 0) {
    const platNote = options.platform !== undefined ? ` ${options.platform}` : "";
    return yield* new FarmCliError({
      code: "NO_ACTIVE_LEASE",
      reason: `no active${platNote} lease found`,
      exitCode: 10,
      hint:
        options.platform !== undefined
          ? `acquire one first with 'farm lease --platform ${options.platform}'`
          : "acquire one first with 'farm lease'",
    });
  }
  return yield* new FarmCliError({
    code: "AMBIGUOUS_LEASE",
    reason: `multiple active leases (${candidates.map((l) => `${l.id}:${l.device_id}`).join(", ")})`,
    exitCode: 2,
    hint: "pass --lease <id> or set FARM_LEASE",
  });
});

export const findDeviceById = Effect.fn("Runtime.findDeviceById")(function* (
  client: FarmClient.FarmClientShape,
  deviceId: string,
) {
  const devices = yield* client.devices();
  return devices.find((d) => d.id === deviceId);
});

interface ResolvedAdbTarget {
  readonly serial: string;
  readonly adbPort: number | undefined;
  readonly bridged: boolean;
}

export const resolveAdbTarget = Effect.fn("Runtime.resolveAdbTarget")(function* (
  client: FarmClient.FarmClientShape,
  lease: LeaseView,
  hubUrl: string,
) {
  if (lease.platform !== "android") {
    return yield* new FarmCliError({
      code: "PLATFORM_MISMATCH",
      reason: `lease ${lease.id} is for ${lease.platform}; 'farm adb' requires an Android lease`,
      exitCode: 2,
    });
  }

  const adbAddr = lease.access?.adb ?? null;
  if (adbAddr !== null && Passthrough.isBridgeAdbTarget(adbAddr)) {
    yield* Passthrough.ensureAdbConnected(adbAddr);
    return {
      serial: adbAddr,
      adbPort: undefined,
      bridged: true,
    } satisfies ResolvedAdbTarget;
  }

  const isLocal = Url.isLoopbackUrl(hubUrl);
  const device = yield* findDeviceById(client, lease.device_id).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const serial = adbAddr ?? lease.access?.device_selector ?? device?.serial;
  if (serial === undefined || serial.trim().length === 0) {
    return yield* new FarmCliError({
      code: "ADB_UNAVAILABLE",
      reason: `lease ${lease.id} does not expose an ADB serial or bridge address`,
      exitCode: 10,
    });
  }

  let adbPort: number | undefined;
  if (isLocal && device?.props.adb_server_port !== undefined) {
    const parsed = Number(device.props.adb_server_port);
    if (Number.isInteger(parsed) && parsed > 0) adbPort = parsed;
  }

  return {
    serial,
    adbPort,
    bridged: false,
  } satisfies ResolvedAdbTarget;
});

interface ResolvedSimctlTarget {
  readonly udid: string;
  readonly deviceSet: string | undefined;
}

export const resolveLocalSimctlTarget = Effect.fn("Runtime.resolveLocalSimctlTarget")(function* (
  client: FarmClient.FarmClientShape,
  lease: LeaseView,
  hubUrl: string,
) {
  if (lease.platform !== "ios") {
    return yield* new FarmCliError({
      code: "PLATFORM_MISMATCH",
      reason: `lease ${lease.id} is for ${lease.platform}; 'farm simctl' requires an iOS simulator lease`,
      exitCode: 2,
    });
  }
  if (!Url.isLoopbackUrl(hubUrl)) {
    return yield* new FarmCliError({
      code: "REMOTE_SIMCTL_UNSUPPORTED",
      reason: `'farm simctl' only works against the local daemon; ${hubUrl} is remote`,
      exitCode: 2,
      hint: "use 'farm ad' for remote iOS simulator control",
    });
  }
  const device = yield* findDeviceById(client, lease.device_id).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (device !== undefined && device.driver !== undefined && device.driver !== "ios-simulator") {
    return yield* new FarmCliError({
      code: "SIMCTL_UNSUPPORTED",
      reason: `device ${device.id} uses driver '${device.driver}', not 'ios-simulator'`,
      exitCode: 2,
    });
  }
  const udid = lease.access?.device_selector ?? device?.serial;
  if (udid === undefined || udid.trim().length === 0) {
    return yield* new FarmCliError({
      code: "SIMCTL_UNAVAILABLE",
      reason: `lease ${lease.id} has no simulator UDID`,
      exitCode: 10,
    });
  }
  return {
    udid,
    deviceSet: device?.props.simctl_device_set,
  } satisfies ResolvedSimctlTarget;
});

export const requireAgentDeviceAccess = Effect.fnUntraced(function* (lease: LeaseView) {
  const access = lease.access;
  if (access === null || access.agent_device_url === null || access.agent_device_token === null) {
    return yield* new FarmCliError({
      code: "AGENT_DEVICE_UNAVAILABLE",
      reason: `lease ${lease.id} does not have an agent-device proxy`,
      exitCode: 10,
      hint: "re-acquire the lease with '--agent-device'",
    });
  }
  return {
    access,
    url: access.agent_device_url,
    token: access.agent_device_token,
  };
});

export const adStateDirForLease = Effect.fn("Runtime.adStateDirForLease")(function* (
  leaseId: string,
) {
  const localDaemon = yield* LocalDaemon.LocalDaemon;
  const path = yield* Path.Path;
  const paths = yield* localDaemon.paths();
  return path.join(paths.root, "ad-state", leaseId);
});

export const readStdinTrimmed = Effect.fn("Runtime.readStdinTrimmed")(function* () {
  const stdio = yield* Stdio.Stdio;
  const raw = yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString);
  return raw.trim();
});

export const buildLeaseRequestFromRunSelector = (
  selector: RunSelectorFlags,
  info: FarmProcessInfoShape,
): FarmClient.LeaseRequestInput => {
  const runId = Url.resolveRunId(selector.runId, info.env);
  const requester = Url.resolveRequester(selector.requester, info.env, info.pid);
  return {
    platform: selector.platform ?? null,
    kind: selector.kind ?? null,
    class: selector.class ?? null,
    model: selector.model ?? null,
    min_os: selector.minOs ?? null,
    os: selector.os ?? null,
    device: selector.device ?? null,
    minutes: selector.minutes ?? null,
    sticky: selector.sticky ?? null,
    wait: selector.wait ?? null,
    purpose: selector.purpose ?? null,
    agent_device: selector.agentDevice,
    mode: selector.mode ?? null,
    except: selector.except,
    baseline: selector.baseline ?? null,
    image_tag: selector.imageTag ?? null,
    requires: selector.requires,
    ephemeral: selector.ephemeral,
    run_id: runId ?? null,
    label: selector.label ?? null,
    lease_id: selector.leaseId ?? null,
    requester,
    exclude_devices: selector.excludeDevices,
  };
};
