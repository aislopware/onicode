import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { DeviceInfo } from "@onicode/devicefarm-contracts/domain";

import { homeDir, type IosConfig } from "../AgentConfig.ts";
import * as CommandRunner from "../CommandRunner.ts";
import {
  clampLogLines,
  type Driver,
  driverError,
  type PrepareRequest,
  type ReleaseRequest,
} from "./Driver.ts";
import * as IosPhysical from "./IosPhysical.ts";
import {
  classifyIosModel,
  filterAndCapLogs,
  isPngOrJpeg,
  matchesAny,
  parseVphoneIdentity,
  parseVphoneScreenDimensions,
  sortById,
  STREAMING_CAPABILITIES,
  type VphoneIdentity,
} from "./parsers.ts";

const PGREP = "/usr/bin/pgrep";
const MARKER_LEASE_SECS = 900;
const BOOT_POLL_SECS = 300;
const BOOT_POLL_INTERVAL = Duration.seconds(3);

const encodeRpcRequest = (method: string, params: Record<string, unknown>): string =>
  JSON.stringify({ method, params });

type RpcResponse =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string };

const parseRpcResponse = (method: string, raw: string): RpcResponse => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if ("result" in record && record.result !== undefined) {
        return { ok: true, result: record.result };
      }
      const err = "error" in record ? JSON.stringify(record.error) : "null";
      return { ok: false, error: `${method}: ${err}` };
    }
    return { ok: false, error: `${method}: non-object RPC reply` };
  } catch {
    return { ok: false, error: `${method}: invalid JSON RPC reply` };
  }
};

const extractStringField = (value: unknown, key: string): string | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
};

const extractLogsText = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  return extractStringField(value, "logs") ?? extractStringField(value, "text");
};

const decodeBase64 = (encoded: string): Uint8Array => {
  const bytes = Buffer.from(encoded, "base64");
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** Virtual `vphone` iOS VMs managed through `vphone-up`/`vphone-down`, state markers, and local HTTP RPC. */
export const make = Effect.fn("Vphone.make")(function* (
  config: IosConfig,
  source: IosPhysical.CoreDeviceSource,
) {
  const runner = yield* CommandRunner.CommandRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const env = yield* HostProcess.Environment;
  const services = yield* Effect.context<
    CommandRunner.CommandRunner | FileSystem.FileSystem | Path.Path
  >();

  const home = homeDir(env);
  const vpHome = config.vphone_home ?? path.join(home, "vphone");
  const machinesDir = config.vphone_machines ?? path.join(home, ".vphone/machines");
  const leased = new Set<string>();
  /** The last `.info` line of each guest, for when the file could not be written. */
  const identities = new Map<string, string>();
  const bootLock = Semaphore.makeUnsafe(1);

  const fail = (operation: string, device: DeviceInfo | undefined, detail: string) =>
    driverError("vphone", operation, device, detail);

  const stateFile = (name: string, ext: string) => path.join(vpHome, "state", `${name}.${ext}`);

  const readState = (name: string, ext: string) =>
    fs.readFileString(stateFile(name, ext)).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => ""),
    );

  // Covered by Vphone.scan's enclosing span.
  /** What the guest itself last reported, kept so a stopped guest still shows its model and OS. */
  const reportedIdentity = Effect.fnUntraced(function* (name: string, info: unknown) {
    // A guest recreated under the same name gets a new directory, so the inode tells the two apart.
    const machine = yield* fs.stat(path.join(machinesDir, name)).pipe(
      Effect.map((stat) => Option.getOrUndefined(stat.ino)),
      Effect.orElseSucceed(() => undefined),
    );
    const saved = yield* readState(name, "info");
    const identity = parseVphoneIdentity(info);
    if (identity !== undefined) {
      if (machine === undefined) return identity;
      const line = `${identity.product} ${identity.os} ${machine}`;
      identities.set(name, line);
      if (line !== saved) yield* Effect.ignore(fs.writeFileString(stateFile(name, "info"), line));
      return identity;
    }
    const [, product, os, owner] = /^(.+) (\S+) (\d+)$/.exec(identities.get(name) ?? saved) ?? [];
    return product && os && owner === String(machine)
      ? ({ product, os } satisfies VphoneIdentity)
      : undefined;
  });

  const vpSpec = (
    script: string,
    name: string,
    timeout: Duration.Input,
  ): CommandRunner.CommandSpec => {
    const scriptPath = path.join(vpHome, "bin", script);
    const [wrapper, ...rest] = config.vphone_wrapper;
    if (wrapper !== undefined) {
      return {
        program: wrapper.replaceAll("~", home),
        args: [...rest, `${scriptPath} ${name}`],
        timeout,
      };
    }
    return {
      program: scriptPath,
      args: [name],
      timeout,
    };
  };

  // Covered by Vphone.scan's enclosing span.
  const vphoneNames = Effect.fnUntraced(function* () {
    const entries = yield* fs
      .readDirectory(machinesDir)
      .pipe(Effect.orElseSucceed((): Array<string> => []));
    const names: Array<string> = [];
    for (const entry of entries) {
      if (entry.startsWith(".") || matchesAny(config.exclude, entry)) continue;
      const hasConfig = yield* fs
        .exists(path.join(machinesDir, entry, "config.plist"))
        .pipe(Effect.orElseSucceed(() => false));
      if (hasConfig) names.push(entry);
    }
    return names.sort(byCodeUnit);
  });

  // Covered by Vphone.scan / Vphone.prepare's enclosing span.
  const vphoneRunning = Effect.fnUntraced(function* (name: string) {
    // vphone 2.x runs a guest in `vphone-vm`, 3.x in `vphone-hv`.
    const pattern = `vphone-(vm|hv).*${path.join(machinesDir, name)}/`;
    const out = yield* Effect.option(
      runner.run({
        program: PGREP,
        args: ["-f", pattern],
        timeout: Duration.seconds(5),
      }),
    );
    return out._tag === "Some" && CommandRunner.succeeded(out.value);
  });

  // Covered by Vphone.scan / Vphone.prepare / Vphone.release's enclosing span.
  const mark = Effect.fnUntraced(function* (name: string, holder: string) {
    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    yield* Effect.ignore(fs.makeDirectory(path.join(vpHome, "state"), { recursive: true }));
    yield* Effect.ignore(fs.writeFileString(stateFile(name, "holder"), `farm:${holder}`));
    yield* Effect.ignore(
      fs.writeFileString(stateFile(name, "lease"), String(nowSecs + MARKER_LEASE_SECS)),
    );
    yield* Effect.ignore(fs.writeFileString(stateFile(name, "last"), String(nowSecs)));
  });

  // Covered by Vphone.prepare / Vphone.release's enclosing span.
  const unmark = Effect.fnUntraced(function* (name: string) {
    yield* Effect.ignore(fs.remove(stateFile(name, "lease"), { force: true }));
    yield* Effect.ignore(fs.remove(stateFile(name, "holder"), { force: true }));
  });

  const rpc = Effect.fn("Vphone.rpc")(function* (
    operation: string,
    device: DeviceInfo | undefined,
    name: string,
    method: string,
    params: Record<string, unknown>,
    timeoutSeconds: number,
  ) {
    const port = yield* readState(name, "port");
    if (port === "") {
      return yield* fail(operation, device, `${name} has no API port yet`);
    }
    const token = yield* readState(name, "token");
    const request = HttpClientRequest.post(`http://127.0.0.1:${port}/v1/rpc`).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.setBody(
        HttpBody.text(encodeRpcRequest(method, params), "application/json"),
      ),
    );
    const response = yield* http.execute(request).pipe(
      Effect.mapError((error) => fail(operation, device, `${method}: ${error.message}`)),
      Effect.timeoutOrElse({
        duration: Duration.seconds(timeoutSeconds),
        orElse: () =>
          Effect.fail(fail(operation, device, `${method}: timed out after ${timeoutSeconds}s`)),
      }),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* fail(operation, device, `${method}: HTTP ${response.status}`);
    }
    const bodyText = yield* response.text.pipe(
      Effect.mapError((error) => fail(operation, device, `${method}: ${error.message}`)),
    );
    const parsed = parseRpcResponse(method, bodyText);
    if (!parsed.ok) return yield* fail(operation, device, parsed.error);
    return parsed.result;
  });

  const scan = Effect.gen(function* () {
    const coreDevices = yield* source.list;
    const byName = new Map(
      coreDevices
        .filter((device) => device.reality === "virtual")
        .map((device) => [device.name, device] as const),
    );
    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const devices: Array<DeviceInfo> = [];

    for (const name of yield* vphoneNames()) {
      if (leased.has(name)) {
        const currentHolder = yield* readState(name, "holder");
        const holder = currentHolder.startsWith("farm:")
          ? currentHolder.slice("farm:".length)
          : currentHolder;
        yield* mark(name, holder);
      }

      const running = yield* vphoneRunning(name);
      const leaseUntilRaw = yield* readState(name, "lease");
      const leaseUntil = Number.parseInt(leaseUntilRaw, 10);
      const holderRaw = yield* readState(name, "holder");
      const otherHolder =
        Number.isFinite(leaseUntil) &&
        leaseUntil > nowSecs &&
        holderRaw !== "" &&
        !holderRaw.startsWith("farm:")
          ? holderRaw
          : undefined;

      let deviceInfoVal: unknown;
      let state: DeviceInfo["state"];
      let detail: string | undefined;

      if (otherHolder !== undefined) {
        state = "unavailable";
        detail = `leased externally by ${otherHolder}`;
      } else if (!running) {
        state = "stopped";
      } else {
        const info = yield* Effect.option(rpc("scan", undefined, name, "device.info", {}, 4));
        if (info._tag === "Some") {
          deviceInfoVal = info.value;
          state = "ready";
        } else {
          state = "unavailable";
          detail = "starting or stopping";
        }
      }

      // CoreDevice does not list vphone 3.x guests.
      const core = byName.get(name);
      const identity = core ?? (yield* reportedIdentity(name, deviceInfoVal));
      const props: Record<string, string> = {};
      if (core !== undefined) props.udid = core.udid;
      if (identity !== undefined) props.product = identity.product;
      const dims = parseVphoneScreenDimensions(deviceInfoVal);
      if (dims !== undefined) {
        props.screen = `${dims[0]}x${dims[1]}`;
      }
      props.running = String(running);

      devices.push({
        id: `ios-vphone-${name}`,
        platform: "ios",
        kind: "virtual",
        driver: "vphone",
        serial: name,
        model: identity?.product ?? "vphone",
        name,
        os_version: identity?.os ?? "",
        class: identity === undefined ? "phone" : classifyIosModel(identity.product),
        state,
        ...(detail === undefined ? {} : { detail }),
        tags: ["vphone"],
        capabilities: STREAMING_CAPABILITIES,
        props,
      });
    }

    return { devices: sortById(devices), catalog: [] };
  }).pipe(Effect.withSpan("Vphone.scan"));

  const prepare = Effect.fn("Vphone.prepare")(function* (
    device: DeviceInfo,
    request: PrepareRequest,
  ) {
    const name = device.serial;
    leased.add(name);
    yield* mark(name, request.holder);

    const cleanup = Effect.gen(function* () {
      leased.delete(name);
      yield* unmark(name);
    });

    yield* Effect.gen(function* () {
      if (!(yield* vphoneRunning(name))) {
        yield* bootLock.withPermit(
          Effect.gen(function* () {
            if (yield* vphoneRunning(name)) return;
            const out = yield* runner
              .run(vpSpec("vphone-up", name, Duration.seconds(360)))
              .pipe(
                Effect.mapError((error) =>
                  fail("prepare", device, `run vphone-up: ${error.message}`),
                ),
              );
            if (!CommandRunner.succeeded(out)) {
              return yield* fail(
                "prepare",
                device,
                `vphone-up ${name}: ${CommandRunner.stdoutText(out).trim()}`,
              );
            }
          }),
        );
      }

      const deadline = (yield* Clock.currentTimeMillis) + BOOT_POLL_SECS * 1000;
      for (;;) {
        const ready = yield* Effect.option(rpc("prepare", device, name, "device.info", {}, 8));
        if (ready._tag === "Some") break;
        if ((yield* Clock.currentTimeMillis) > deadline) {
          return yield* fail(
            "prepare",
            device,
            `${name} did not answer within ${BOOT_POLL_SECS} s`,
          );
        }
        yield* Effect.sleep(BOOT_POLL_INTERVAL);
      }

      yield* Effect.ignore(rpc("prepare", device, name, "screen.unlock", {}, 30));
    }).pipe(Effect.onError(() => cleanup));
  });

  const release = Effect.fn("Vphone.release")(function* (
    device: DeviceInfo,
    request: ReleaseRequest,
  ) {
    const name = device.serial;
    leased.delete(name);
    yield* unmark(name);
    if (request.stop) {
      yield* Effect.ignore(runner.run(vpSpec("vphone-down", name, Duration.seconds(120))));
    }
  });

  // Covered by Vphone.screenshot / Vphone.liveFrame's enclosing span.
  const captureRaw = Effect.fnUntraced(function* (device: DeviceInfo) {
    const reply = yield* rpc("screenshot", device, device.serial, "screen.screenshot", {}, 30);
    const encoded = extractStringField(reply, "data");
    if (encoded === undefined) {
      return yield* fail("screenshot", device, "no image data");
    }
    const bytes = decodeBase64(encoded);
    if (bytes.length === 0) {
      return yield* fail("screenshot", device, "vphone screen.screenshot returned empty image");
    }
    return bytes;
  });

  const screenshot = Effect.fn("Vphone.screenshot")(function* (device: DeviceInfo) {
    const raw = yield* captureRaw(device);
    return yield* IosPhysical.convertToPng(raw).pipe(
      Effect.provideContext(services),
      Effect.mapError((detail) => fail("screenshot", device, detail)),
    );
  });

  const liveFrame = Effect.fn("Vphone.liveFrame")(function* (device: DeviceInfo) {
    const raw = yield* captureRaw(device);
    if (isPngOrJpeg(raw)) return raw;
    return yield* IosPhysical.convertToPng(raw).pipe(
      Effect.provideContext(services),
      Effect.mapError((detail) => fail("screenshot", device, detail)),
    );
  });

  const logs = Effect.fn("Vphone.logs")(function* (
    device: DeviceInfo,
    lines: number,
    filter: string | undefined,
  ) {
    const limit = clampLogLines(lines);
    const reply = yield* Effect.option(
      rpc("logs", device, device.serial, "device.logs", { lines: limit }, 10),
    );
    if (reply._tag === "Some") {
      const raw = extractLogsText(reply.value);
      if (raw !== undefined) {
        return filterAndCapLogs(raw, limit, filter);
      }
    }
    return `Direct host log capture is not supported by vphone ${device.name} (${device.serial}); use \`agent-device\` for iOS logs.\n`;
  });

  return {
    kinds: ["vphone"],
    scan,
    prepare,
    release,
    screenshot,
    liveFrame,
    logs,
  } satisfies Driver;
});
