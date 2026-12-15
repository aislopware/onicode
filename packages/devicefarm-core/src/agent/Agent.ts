import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { WebSocket } from "ws";

import {
  type AgentMsg,
  AgentMsgJson,
  HubMsgJson,
  type StreamKind,
} from "@onicode/devicefarm-contracts/agentProtocol";
import type {
  CatalogTemplate,
  DeviceCapabilities,
  DeviceInfo,
  DriverKind,
  HostHealth as HostHealthWire,
} from "@onicode/devicefarm-contracts/domain";
import { isMutatingIosDiagOp } from "@onicode/devicefarm-contracts/iosDiag";
import { isPng, parseImageDimensions } from "@onicode/devicefarm-contracts/serveSim";

import * as AdbBridge from "../adb/AdbBridge.ts";
import * as AdbHostClient from "../adb/AdbHostClient.ts";
import * as AgentConfig from "./AgentConfig.ts";
import * as AgentDeviceProcess from "./AgentDeviceProcess.ts";
import * as CommandRunner from "./CommandRunner.ts";
import * as FrameSource from "./FrameSource.ts";
import * as HostHealth from "./HostHealth.ts";
import * as LeaseManager from "./LeaseManager.ts";
import * as StreamServer from "./StreamServer.ts";
import * as AndroidEmu from "./drivers/AndroidEmu.ts";
import * as AndroidUsb from "./drivers/AndroidUsb.ts";
import { type Driver, driverError, effectiveDriver } from "./drivers/Driver.ts";
import * as IosDiag from "./drivers/IosDiag.ts";
import * as IosPhysical from "./drivers/IosPhysical.ts";
import * as IosSim from "./drivers/IosSim.ts";
import * as Vphone from "./drivers/Vphone.ts";
import { parseScreenProp, sortById } from "./drivers/parsers.ts";

export const INVENTORY_REFRESH_MS = 60_000;
export const INVENTORY_POLL_INTERVAL = Duration.seconds(15);
export const INVENTORY_DEBOUNCE = Duration.millis(500);
export const HEALTH_INTERVAL = Duration.seconds(10);
export const HEALTH_REPORT_INTERVAL_MS = 30_000;
export const CONTROL_IDLE_TIMEOUT = Duration.seconds(90);
const AGENT_DEVICE_TUNNEL_IDLE_TIMEOUT = Duration.seconds(90);
const SCREENSHOT_CACHE_MAX_AGE_MS = FrameSource.FRESH_FRAME_MAX_AGE_MS;
export const BACKOFF_RESET_SESSION_MS = 60_000;
export const MAX_BACKOFF_SECS = 30;
const WS_MAX_PAYLOAD = 64 << 20;

const encodeAgentMsg = Schema.encodeEffect(AgentMsgJson);
const decodeHubMsg = Schema.decodeEffect(HubMsgJson);

export class WsDialError extends Schema.TaggedError<WsDialError>()("WsDialError", {
  url: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `WebSocket connection failed for ${this.url}.`;
  }
}

export type ControlEvent = StreamServer.StreamMessage | { readonly _tag: "Activity" };

export interface ControlSocket {
  readonly incoming: Queue.Dequeue<ControlEvent, Cause.Done>;
  readonly sendText: (text: string) => Effect.Effect<void, StreamServer.StreamSendError>;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
}

export interface WsDialer {
  readonly connectControl: (
    url: string,
    bearerToken: string,
  ) => Effect.Effect<ControlSocket, WsDialError, Scope.Scope>;
  readonly connectStream: (
    url: string,
    bearerToken: string,
  ) => Effect.Effect<StreamServer.StreamSocket, WsDialError, Scope.Scope>;
}

export interface AgentRunOptions {
  readonly version?: string | undefined;
  readonly drivers?: ReadonlyArray<Driver> | undefined;
  readonly agentDevice?: AgentDeviceProcess.AgentDeviceManager | undefined;
  readonly iosDiag?: IosDiag.IosDiagService | undefined;
  readonly wsDialer?: WsDialer | undefined;
  readonly maxSessions?: number | undefined;
}

/** Send inventory when it changed, or at least once every 60s so a restarted hub catches up. */
export const inventoryDue = (
  changed: boolean,
  lastAtMs: number | undefined,
  nowMs: number,
): boolean => changed || lastAtMs === undefined || nowMs - lastAtMs > INVENTORY_REFRESH_MS;

/** Reconnect backoff in seconds: doubles up to 30s. */
export const nextBackoffSeconds = (secs: number): number =>
  Math.min(MAX_BACKOFF_SECS, Math.max(1, secs) * 2);

/** Resets reconnect backoff to 1s after a healthy session (>60s) or clean exit; otherwise doubles. */
export const sessionBackoffSeconds = (
  currentBackoffSecs: number,
  sessionDurationMs: number,
  cleanExit: boolean,
): number =>
  cleanExit || sessionDurationMs > BACKOFF_RESET_SESSION_MS
    ? 1
    : nextBackoffSeconds(currentBackoffSecs);

export const buildHubWsUrl = (hubBase: string, routePath: string): string => {
  const normalized = hubBase
    .replace(/\/+$/, "")
    .replace(/^http:\/\//i, "ws://")
    .replace(/^https:\/\//i, "wss://");
  return `${normalized}${routePath.startsWith("/") ? routePath : `/${routePath}`}`;
};

const openRawWebSocket = Effect.fn("Agent.openRawWebSocket")(function* (
  url: string,
  bearerToken: string,
) {
  return yield* Effect.callback<WebSocket, WsDialError>((resume) => {
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${bearerToken}` },
      maxPayload: WS_MAX_PAYLOAD,
    });
    const onError = (cause: unknown) => {
      cleanup();
      socket.terminate();
      resume(Effect.fail(new WsDialError({ url, cause })));
    };
    const onUnexpectedResponse = (_req: unknown, res: { readonly statusCode?: number }) => {
      cleanup();
      socket.terminate();
      resume(
        Effect.fail(
          new WsDialError({ url, cause: `unexpected HTTP status ${res.statusCode ?? 0}` }),
        ),
      );
    };
    const onOpen = () => {
      cleanup();
      resume(Effect.succeed(socket));
    };
    const cleanup = () => {
      socket.off("open", onOpen);
      socket.off("error", onError);
      socket.off("unexpected-response", onUnexpectedResponse);
    };
    socket.once("open", onOpen);
    socket.once("error", onError);
    socket.once("unexpected-response", onUnexpectedResponse);
    return Effect.sync(() => {
      cleanup();
      socket.terminate();
    });
  });
});

export const defaultWsDialer: WsDialer = {
  connectControl: Effect.fn("Agent.connectControl")(function* (url: string, bearerToken: string) {
    const raw = yield* openRawWebSocket(url, bearerToken);
    const events = yield* Queue.unbounded<ControlEvent, Cause.Done>();
    const wrapped = yield* StreamServer.fromWebSocket(raw, {
      onActivity: () => void Queue.offerUnsafe(events, { _tag: "Activity" }),
    });
    yield* Effect.gen(function* () {
      for (;;) {
        const msg = yield* Queue.take(wrapped.incoming).pipe(
          Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
        );
        if (msg === undefined) {
          yield* Queue.end(events);
          return;
        }
        yield* Queue.offer(events, msg);
      }
    }).pipe(Effect.forkScoped);
    return {
      incoming: events,
      sendText: wrapped.sendText,
      close: wrapped.close,
    } satisfies ControlSocket;
  }),
  connectStream: Effect.fn("Agent.connectStream")(function* (url: string, bearerToken: string) {
    const raw = yield* openRawWebSocket(url, bearerToken);
    return yield* StreamServer.fromWebSocket(raw);
  }),
};

const aggregatedCapabilities = (
  drivers: ReadonlyMap<DriverKind, Driver>,
  hasAgentDevice: boolean,
): DeviceCapabilities => {
  const hasAndroid = drivers.has("android-usb") || drivers.has("android-emulator");
  const hasAny =
    hasAndroid ||
    drivers.has("ios-physical") ||
    drivers.has("vphone") ||
    drivers.has("ios-simulator");
  return {
    adb: hasAndroid,
    agent_device: hasAgentDevice,
    stream: hasAny,
    mjpeg: hasAny,
    screenshot: true,
  };
};

/** Runs an agent against the hub configured in `config` until interrupted or `maxSessions` completes. */
export const runConfig = Effect.fn("Agent.runConfig")(function* (
  config: AgentConfig.AgentConfig,
  options: AgentRunOptions = {},
) {
  const runner = yield* CommandRunner.CommandRunner;
  const token = yield* AgentConfig.resolveToken(config);
  const dialer = options.wsDialer ?? defaultWsDialer;
  const version = options.version ?? "0.0.0";

  let coreDeviceSource: IosPhysical.CoreDeviceSource | undefined;
  const driverList: Array<Driver> = [];
  if (options.drivers !== undefined) {
    driverList.push(...options.drivers);
  } else {
    if (config.android?.enabled) {
      driverList.push(yield* AndroidUsb.make(config.android));
    }
    if (config.android_emu?.enabled) {
      driverList.push(yield* AndroidEmu.make(config.android_emu, config.id));
    }
    if (config.ios?.enabled && (config.ios.real || config.ios.vphone)) {
      coreDeviceSource = yield* IosPhysical.makeCoreDeviceSource();
      if (config.ios.real) driverList.push(yield* IosPhysical.make(config.ios, coreDeviceSource));
      if (config.ios.vphone) driverList.push(yield* Vphone.make(config.ios, coreDeviceSource));
    }
    if (config.ios_sim?.enabled) {
      driverList.push(yield* IosSim.make(config.ios_sim, config.id));
    }
  }

  const iosDiag = options.iosDiag ?? (yield* IosDiag.make(coreDeviceSource));
  yield* Effect.addFinalizer(() => iosDiag.clearAllConditions);

  const drivers = new Map<DriverKind, Driver>();
  for (const driver of driverList) {
    for (const kind of driver.kinds) {
      drivers.set(kind, driver);
    }
  }

  const agentDevice =
    options.agentDevice ??
    (config.agent_device === undefined
      ? undefined
      : yield* AgentDeviceProcess.make(config.agent_device));

  if (agentDevice !== undefined) {
    yield* Effect.addFinalizer(() => agentDevice.stopAll);
    yield* agentDevice.cleanupStale;
  }

  const rescanQueue = yield* Queue.sliding<void>(1);
  const requestRescan = Queue.offer(rescanQueue, undefined).pipe(Effect.asVoid);

  for (const driver of driverList) {
    if (driver.track !== undefined) {
      yield* Effect.forkScoped(driver.track(requestRescan));
    }
  }

  const scanLock = Semaphore.makeUnsafe(1);
  const inventory = new Map<string, DeviceInfo>();
  const screenDims = new Map<string, readonly [number, number]>();
  const pressureTracker = new HostHealth.MemoryPressureTracker();
  let lastHostHealth: HostHealthWire | undefined;
  let activeOutbox: Queue.Queue<AgentMsg, Cause.Done> | undefined;

  const sendToHub = Effect.fnUntraced(function* (msg: AgentMsg) {
    const outbox = activeOutbox;
    if (outbox === undefined) return false;
    return yield* Queue.offer(outbox, msg);
  });

  const logHub = (level: string, message: string) =>
    sendToHub({
      type: "log",
      device_id: null,
      message: `[${level}] ${message}`,
    }).pipe(Effect.asVoid);

  const scan = scanLock.withPermit(
    Effect.gen(function* () {
      const allDevices: Array<DeviceInfo> = [];
      const allCatalog: Array<CatalogTemplate> = [];

      for (const driver of driverList) {
        const result = yield* driver.scan;
        allDevices.push(...result.devices);
        allCatalog.push(...result.catalog);
      }

      const hasAgentDevice = agentDevice !== undefined;
      const enriched = allDevices.map((device) => {
        const cachedDims =
          device.props.screen === undefined ? screenDims.get(device.id) : undefined;
        const props =
          cachedDims !== undefined
            ? {
                ...device.props,
                screen: `${cachedDims[0]}x${cachedDims[1]}`,
              }
            : device.props;
        const tags = [...device.tags];
        for (const tag of config.tags) {
          if (!tags.includes(tag)) tags.push(tag);
        }
        return {
          ...device,
          capabilities: hasAgentDevice
            ? { ...device.capabilities, agent_device: true }
            : device.capabilities,
          props,
          tags,
        } satisfies DeviceInfo;
      });

      const devices = sortById(enriched);
      const catalog = sortById(allCatalog);
      inventory.clear();
      for (const device of devices) {
        inventory.set(device.id, device);
      }
      return { devices, catalog };
    }).pipe(Effect.withSpan("Agent.scan")),
  );

  // Covered by caller's enclosing operation span.
  const resolveDevice = Effect.fnUntraced(function* (deviceId: string) {
    const cached = inventory.get(deviceId);
    if (cached !== undefined) return cached;
    yield* scan;
    return inventory.get(deviceId);
  });

  const recordFrameDimensions = (deviceId: string, bytes: Uint8Array) => {
    const dims = parseImageDimensions(bytes);
    if (dims !== undefined) {
      screenDims.set(deviceId, [dims.width, dims.height]);
    }
  };

  const captureScreenshot = Effect.fn("Agent.captureScreenshot")(function* (device: DeviceInfo) {
    const kind = effectiveDriver(device);
    const driver = drivers.get(kind);
    if (driver === undefined) {
      return yield* driverError(
        kind,
        "screenshot",
        device,
        `${kind} driver is not enabled on this agent`,
      );
    }
    const bytes = yield* driver.screenshot(device);
    recordFrameDimensions(device.id, bytes);
    return bytes;
  });

  const captureLiveFrame = Effect.fn("Agent.captureLiveFrame")(function* (device: DeviceInfo) {
    const kind = effectiveDriver(device);
    const driver = drivers.get(kind);
    if (driver === undefined) {
      return yield* driverError(
        kind,
        "screenshot",
        device,
        `${kind} driver is not enabled on this agent`,
      );
    }
    const bytes = yield* driver.liveFrame(device);
    recordFrameDimensions(device.id, bytes);
    return bytes;
  });

  const captureLogs = Effect.fn("Agent.captureLogs")(function* (
    device: DeviceInfo,
    lines: number,
    filter: string | undefined,
  ) {
    const kind = effectiveDriver(device);
    const driver = drivers.get(kind);
    if (driver === undefined) {
      return yield* driverError(
        kind,
        "logs",
        device,
        `${kind} driver is not enabled on this agent`,
      );
    }
    return yield* driver.logs(device, lines, filter);
  });

  // Covered by Agent.handleOpenStream's span.
  const resolveDeviceForInput = Effect.fnUntraced(function* (device: DeviceInfo) {
    if (parseScreenProp(device) !== undefined) return device;
    let dims = screenDims.get(device.id);
    if (dims === undefined) {
      const probed = yield* captureLiveFrame(device).pipe(
        Effect.timeout(Duration.seconds(5)),
        Effect.option,
      );
      if (probed._tag === "Some") {
        const parsed = parseImageDimensions(probed.value);
        if (parsed !== undefined) dims = [parsed.width, parsed.height];
      }
    }
    if (dims === undefined) return device;
    return {
      ...device,
      props: { ...device.props, screen: `${dims[0]}x${dims[1]}` },
    } satisfies DeviceInfo;
  });

  const frameSource = yield* FrameSource.make({
    capture: Effect.fn("Agent.capture")(function* (
      deviceId: string,
      format: FrameSource.FrameFormat,
    ) {
      const device = yield* resolveDevice(deviceId);
      if (device === undefined) {
        return yield* driverError(
          "android-usb",
          "screenshot",
          undefined,
          `device ${deviceId} not found`,
        );
      }
      return format === "png" ? yield* captureScreenshot(device) : yield* captureLiveFrame(device);
    }),
  });

  const leaseManager = LeaseManager.make({
    resolveDevice,
    driverFor: (kind) => drivers.get(kind),
    agentDevice,
    onRelease: (deviceId, device) => iosDiag.clearConditionForDeviceId(deviceId, device),
  });

  const workFibers = yield* FiberSet.make();

  // Inventory loop: scan on change notifications (+500ms debounce) or every 15s; send on change or >60s.
  yield* Effect.gen(function* () {
    let lastSentSig = "";
    let lastSentAt: number | undefined;
    for (;;) {
      const { devices, catalog } = yield* scan;
      const msg: AgentMsg = { type: "inventory", devices, catalog };
      const encoded = yield* encodeAgentMsg(msg).pipe(Effect.orElseSucceed(() => ""));
      const now = yield* Clock.currentTimeMillis;
      if (inventoryDue(encoded !== lastSentSig, lastSentAt, now) && (yield* sendToHub(msg))) {
        lastSentSig = encoded;
        lastSentAt = yield* Clock.currentTimeMillis;
      }
      const triggered = yield* Queue.take(rescanQueue).pipe(
        Effect.timeoutOption(INVENTORY_POLL_INTERVAL),
      );
      if (triggered._tag === "Some") {
        yield* Effect.sleep(INVENTORY_DEBOUNCE);
        yield* Queue.clear(rescanQueue);
      }
    }
  }).pipe(Effect.forkScoped);

  // Health & crash-recovery loop every 10s.
  yield* Effect.gen(function* () {
    let lastStep: HostHealth.PressureStep = "none";
    let lastSentAt: number | undefined;
    for (;;) {
      yield* Effect.sleep(HEALTH_INTERVAL);
      const sample = yield* HostHealth.sampleHostMemory();
      const nowMs = yield* Clock.currentTimeMillis;
      let stepChanged = false;
      if (sample !== undefined) {
        const step = pressureTracker.observe(sample, Math.floor(nowMs / 1000));
        if (step !== lastStep) {
          lastStep = step;
          stepChanged = true;
          const level = step === "none" ? "info" : step === "warming_paused" ? "warn" : "error";
          const msg = `host memory pressure transitioned to ${HostHealth.pressureStepLabel(step)} (${HostHealth.availablePercent(sample)}% available)`;
          yield* logHub(level, msg);
        }
      }
      if (
        stepChanged ||
        lastSentAt === undefined ||
        nowMs - lastSentAt >= HEALTH_REPORT_INTERVAL_MS
      ) {
        const health = yield* HostHealth.collectHostHealth(
          sample,
          lastStep,
          config.health_disk_paths,
        );
        lastHostHealth = health;
        if (yield* sendToHub({ type: "host_health", ...health })) {
          lastSentAt = nowMs;
        }
      }
      yield* leaseManager.checkLeasedDevices(new Map(inventory), { logHub, requestRescan });
    }
  }).pipe(Effect.forkScoped);

  const handleOpenStream = Effect.fn("Agent.handleOpenStream")(function* (
    streamId: string,
    deviceId: string,
    kind: StreamKind,
  ) {
    const ws = yield* dialer.connectStream(
      buildHubWsUrl(config.hub, `/agent/stream/${streamId}`),
      token,
    );
    const device = yield* resolveDevice(deviceId);
    if (device === undefined) {
      yield* ws.close(1011, `device ${deviceId} not found`);
      return;
    }

    const driver = drivers.get(effectiveDriver(device));
    switch (kind.kind) {
      case "adb": {
        const target =
          driver?.adbTarget !== undefined
            ? yield* driver.adbTarget(device)
            : { server: AdbHostClient.DEFAULT_ADB_SERVER, serial: device.serial };
        yield* AdbBridge.serve({
          client: StreamServer.socketToByteChannel(ws),
          server: target.server,
          serial: target.serial,
        });
        return;
      }
      case "screenshot": {
        const freshPng = yield* frameSource.freshFrame(
          device.id,
          "png",
          SCREENSHOT_CACHE_MAX_AGE_MS,
        );
        const cached =
          freshPng !== undefined && isPng(freshPng)
            ? freshPng
            : yield* frameSource.freshFrame(device.id, "live", SCREENSHOT_CACHE_MAX_AGE_MS);
        const bytes =
          cached !== undefined && isPng(cached) ? cached : yield* captureScreenshot(device);
        yield* StreamServer.serveScreenshot(ws, bytes);
        return;
      }
      case "agent_device": {
        const port = agentDevice === undefined ? undefined : yield* agentDevice.port(kind.lease_id);
        if (port === undefined) {
          yield* ws.close(1011, `lease ${kind.lease_id} has no agent-device proxy here`);
          return;
        }
        const channel = yield* AdbHostClient.connect({ host: "127.0.0.1", port });
        yield* StreamServer.pumpSocketAndChannel(ws, channel, {
          idleTimeout: AGENT_DEVICE_TUNNEL_IDLE_TIMEOUT,
        });
        return;
      }
      case "mjpeg": {
        const sub = yield* frameSource.subscribe(device.id, "live");
        yield* StreamServer.serveMjpeg(ws, sub);
        return;
      }
      case "video": {
        const sub = yield* frameSource.subscribe(device.id, "live");
        yield* StreamServer.serveVideo(ws, sub);
        return;
      }
      case "input": {
        const resolved = yield* resolveDeviceForInput(device);
        const inputTarget =
          driver?.inputTarget !== undefined ? yield* driver.inputTarget(resolved) : undefined;
        yield* StreamServer.serveInput(ws, resolved, inputTarget, runner);
        return;
      }
      case "logs": {
        yield* StreamServer.serveLogs(ws, captureLogs(device, kind.lines, kind.filter));
        return;
      }
      case "ios_diag": {
        const execDiag = isMutatingIosDiagOp(kind.op)
          ? leaseManager.deviceLocks.withPermit(
              device.id,
              Effect.gen(function* () {
                if (!leaseManager.isLeaseActive(kind.lease_id, device.id)) {
                  return yield* driverError(
                    effectiveDriver(device),
                    `ios_diag:${kind.op.op}`,
                    device,
                    `lease ${kind.lease_id} is no longer active`,
                  );
                }
                return yield* iosDiag.run(device, kind.op);
              }),
            )
          : iosDiag.run(device, kind.op);
        yield* StreamServer.serveIosDiag(ws, execDiag);
        return;
      }
    }
  }, Effect.scoped);

  const runSession = Effect.fn("Agent.session")(function* () {
    const ws = yield* dialer.connectControl(buildHubWsUrl(config.hub, "/agent/connect"), token);
    const outbox = yield* Queue.bounded<AgentMsg, Cause.Done>(64);
    activeOutbox = outbox;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (activeOutbox === outbox) activeOutbox = undefined;
        Queue.endUnsafe(outbox);
      }),
    );

    yield* Effect.gen(function* () {
      for (;;) {
        const msg = yield* Queue.take(outbox).pipe(
          Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
        );
        if (msg === undefined) return;
        const encoded = yield* Effect.option(encodeAgentMsg(msg));
        if (encoded._tag === "None") continue;
        const sent = yield* Effect.option(ws.sendText(encoded.value));
        if (sent._tag === "None") {
          yield* Queue.end(outbox);
          yield* ws.close();
          return;
        }
      }
    }).pipe(Effect.forkScoped);

    const hostnameOut = yield* Effect.option(
      runner.run({ program: "hostname", args: [], timeout: Duration.seconds(5) }),
    );
    const hostname =
      hostnameOut._tag === "Some" && CommandRunner.succeeded(hostnameOut.value)
        ? CommandRunner.stdoutText(hostnameOut.value).trim()
        : "";
    const agentDeviceVersion = agentDevice === undefined ? undefined : yield* agentDevice.version;
    const { devices, catalog } = yield* scan;

    yield* Queue.offer(outbox, {
      type: "hello",
      agent_id: config.id,
      hostname,
      version,
      ...(agentDeviceVersion === undefined ? {} : { agent_device_version: agentDeviceVersion }),
      capabilities: aggregatedCapabilities(drivers, agentDevice !== undefined),
      catalog,
    });
    yield* requestRescan;
    yield* Queue.offer(outbox, { type: "inventory", devices, catalog });

    let initialHealth = lastHostHealth;
    if (initialHealth === undefined) {
      const mem = yield* HostHealth.sampleHostMemory();
      initialHealth = yield* HostHealth.collectHostHealth(mem, "none", config.health_disk_paths);
      lastHostHealth = initialHealth;
    }
    yield* Queue.offer(outbox, { type: "host_health", ...initialHealth });

    for (;;) {
      const event = yield* Queue.take(ws.incoming).pipe(
        Effect.catchIf(Cause.isDone, () => Effect.as(Effect.void, undefined)),
        Effect.timeoutOption(CONTROL_IDLE_TIMEOUT),
      );
      if (event._tag === "None" || event.value === undefined) break;
      if (event.value._tag !== "Text") continue;
      const decoded = yield* Effect.result(decodeHubMsg(event.value.text));
      if (decoded._tag === "Failure") {
        yield* Effect.logWarning(`bad hub message: ${decoded.failure.message}`);
        continue;
      }
      const msg = decoded.success;
      switch (msg.type) {
        case "lease_start":
          yield* FiberSet.run(
            workFibers,
            Effect.gen(function* () {
              const result = yield* leaseManager.start({
                leaseId: msg.lease_id,
                deviceId: msg.device_id,
                holder: msg.holder,
                options: msg.options,
              });
              yield* sendToHub({
                type: "lease_ready",
                lease_id: msg.lease_id,
                ok: result.ok,
                error: result.error,
                agent_device_token: result.agentDeviceToken,
                ...(result.effectiveSerial === undefined
                  ? {}
                  : { effective_serial: result.effectiveSerial }),
                ...(result.effectiveSimctlDeviceSet === undefined
                  ? {}
                  : { effective_simctl_device_set: result.effectiveSimctlDeviceSet }),
              });
              yield* requestRescan;
            }),
          );
          break;
        case "lease_end":
          yield* FiberSet.run(
            workFibers,
            Effect.gen(function* () {
              yield* leaseManager.end({
                leaseId: msg.lease_id,
                deviceId: msg.device_id,
                reason: msg.reason,
                stop: msg.stop,
              });
              yield* requestRescan;
            }),
          );
          break;
        case "open_stream":
          yield* FiberSet.run(
            workFibers,
            handleOpenStream(msg.stream_id, msg.device_id, msg.kind).pipe(
              Effect.catch((error) =>
                Effect.logWarning(`stream ${msg.stream_id} failed: ${error.message}`),
              ),
            ),
          );
          break;
      }
    }
  }, Effect.scoped);

  let backoffSecs = 1;
  let completedSessions = 0;
  for (;;) {
    const startedAt = yield* Clock.currentTimeMillis;
    const outcome = yield* Effect.result(runSession());
    const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
    if (outcome._tag === "Failure") {
      yield* Effect.logWarning(`hub session: ${outcome.failure.message}`);
    }
    completedSessions += 1;
    if (options.maxSessions !== undefined && completedSessions >= options.maxSessions) {
      return;
    }
    if (elapsedMs > BACKOFF_RESET_SESSION_MS) {
      backoffSecs = 1;
    }
    yield* Effect.sleep(Duration.seconds(backoffSecs));
    backoffSecs = nextBackoffSeconds(backoffSecs);
  }
}, Effect.scoped);

export const run = Effect.fn("Agent.run")(function* (
  configPath: string,
  options: AgentRunOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(configPath);
  const config = yield* AgentConfig.decodeToml(raw);
  yield* runConfig(config, options);
});
