// oxlint-disable effecttsgo/node-builtin-import -- Proxies HTTP/1.1 over a WebSocket byte tunnel via node:http and node:stream.Duplex.
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import {
  AD_CREDENTIAL_HEADERS,
  AgentDeviceHeader,
  MAX_RPC_BYTES,
  rpcProtocolHeaderProblem,
  supportsCheckedRpc,
} from "@onicode/devicefarm-contracts/agentDevice";
import {
  FarmBadGateway,
  FarmBadRequest,
  FarmForbidden,
  FarmGone,
  FarmPayloadTooLarge,
} from "@onicode/devicefarm-contracts/errors";
import { MAX_FRAME_BYTES } from "@onicode/devicefarm-contracts/serveSim";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import type * as HttpServerError from "effect/http/HttpServerError";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { type Pin, pinRpc } from "./AdPolicy.ts";
import { AgentRegistry } from "./AgentRegistry.ts";
import { Audit } from "./Audit.ts";
import { LeaseSignals } from "./LeaseSignals.ts";
import type { LeaseRow } from "./model.ts";
import { StreamBroker } from "./StreamBroker.ts";
import { isJsonObject, type JsonValue } from "./util.ts";
import type { WsConn } from "./WsConn.ts";

export const MAX_PREFLIGHT_RESP_BYTES = 1 << 20;
export const POOL_IDLE_TTL_MS = 60_000;
export const POOL_MAX_IDLE_PER_LEASE = 4;
const MAX_CONCURRENT_RPCS = 8;
const RESPONSE_HIGH_WATER = 16;
const RESPONSE_LOW_WATER = 4;
const SOCKET_FREE_WAIT_MS = 200;
const WS_OPEN = 1;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
]);

const CREDENTIAL_HEADER_SET = new Set<string>(AD_CREDENTIAL_HEADERS);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();
const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const SCREENSHOT_RPC_BODY = utf8Encoder.encode(
  JSON.stringify({
    jsonrpc: "2.0",
    id: "farm-screenshot",
    method: "agent_device.command",
    params: { command: "screenshot", positionals: [], flags: {} },
  }),
);

export type ProxyFailure =
  | FarmBadRequest
  | FarmForbidden
  | FarmGone
  | FarmPayloadTooLarge
  | FarmBadGateway;

const looksLikeIosUdid = (raw: string): boolean => {
  const s = raw.trim();
  if (s === "" || s.startsWith("-") || s.endsWith("-") || s.includes("--")) return false;
  let hexCount = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    const isHex =
      (ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x46) || (ch >= 0x61 && ch <= 0x66);
    if (isHex) hexCount += 1;
    else if (ch !== 0x2d) return false;
  }
  return hexCount >= 24;
};

/**
 * Rewrites `upload.url` in an `/upload/preflight` JSON response to route back through the hub and
 * strips internal proxy auth headers from `upload.headers` so the lease token never leaks.
 */
export const rewritePreflightUploadUrl = (
  raw: Uint8Array,
  publicBase: string,
  mountPrefix: string,
): Uint8Array => {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(utf8Decoder.decode(raw)) as JsonValue;
  } catch {
    return raw;
  }
  if (!isJsonObject(parsed)) return raw;
  const root: Record<string, JsonValue> = { ...parsed };
  const uploadId = typeof root.uploadId === "string" ? root.uploadId : undefined;
  if (!isJsonObject(root.upload)) return raw;
  const uploadObj: Record<string, JsonValue> = { ...root.upload };
  let modified = false;

  if (isJsonObject(uploadObj.headers)) {
    const headers: Record<string, JsonValue> = { ...uploadObj.headers };
    let headersModified = false;
    for (const key of Object.keys(headers)) {
      if (CREDENTIAL_HEADER_SET.has(key.toLowerCase())) {
        delete headers[key];
        headersModified = true;
      }
    }
    if (headersModified) {
      uploadObj.headers = headers;
      modified = true;
    }
  }

  if (typeof uploadObj.url === "string") {
    const origUrl = uploadObj.url;
    const queryAt = origUrl.indexOf("?");
    const pathPart = queryAt < 0 ? origUrl : origUrl.slice(0, queryAt);
    const query = queryAt < 0 ? "" : origUrl.slice(queryAt + 1);
    const directIdx = pathPart.lastIndexOf("/upload/direct/");
    const fromUrl =
      directIdx >= 0 ? pathPart.slice(directIdx + "/upload/direct/".length) : undefined;
    const validFromUrl =
      fromUrl !== undefined && fromUrl !== "" && !fromUrl.includes("://") ? fromUrl : undefined;
    const uid = uploadId ?? validFromUrl;
    if (uid !== undefined) {
      const base = publicBase.replace(/\/+$/, "");
      const prefix = mountPrefix.replace(/\/+$/, "");
      uploadObj.url =
        query === ""
          ? `${base}${prefix}/upload/direct/${uid}`
          : `${base}${prefix}/upload/direct/${uid}?${query}`;
      modified = true;
    }
  }

  if (!modified) return raw;
  root.upload = uploadObj;
  return utf8Encoder.encode(JSON.stringify(root));
};

const headerHasToken = (
  value: string | ReadonlyArray<string> | undefined,
  token: string,
): boolean => {
  if (value === undefined) return false;
  const target = token.toLowerCase();
  const list: ReadonlyArray<string> = typeof value === "string" ? [value] : value;
  return list.some((entry) =>
    entry.split(",").some((part) => part.trim().toLowerCase() === target),
  );
};

const findHeaderCaseInsensitive = (
  headers: Readonly<Record<string, string | undefined>>,
  lowerName: string,
): string | undefined => {
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && key.toLowerCase() === lowerName) return value;
  }
  return undefined;
};

const isIdempotentMethod = (method: string): boolean => {
  const upper = method.toUpperCase();
  return upper === "GET" || upper === "HEAD" || upper === "OPTIONS";
};

const isHttp11OrNewer = (version: string): boolean => {
  const dot = version.indexOf(".");
  if (dot < 0) return false;
  const major = Number.parseInt(version.slice(0, dot), 10);
  const minor = Number.parseInt(version.slice(dot + 1), 10);
  return major > 1 || (major === 1 && minor >= 1);
};

const parseKeepAliveDirectives = (
  header: string | ReadonlyArray<string> | undefined,
): { readonly timeoutMs: number | undefined; readonly max: number | undefined } => {
  if (header === undefined) return { timeoutMs: undefined, max: undefined };
  const raw = typeof header === "string" ? header : header.join(",");
  const timeoutMatch = /(?:^|[,\s])timeout\s*=\s*(\d+)/i.exec(raw);
  const maxMatch = /(?:^|[,\s])max\s*=\s*(\d+)/i.exec(raw);
  const timeoutSecs =
    timeoutMatch?.[1] === undefined ? undefined : Number.parseInt(timeoutMatch[1], 10);
  const maxVal = maxMatch?.[1] === undefined ? undefined : Number.parseInt(maxMatch[1], 10);
  return {
    timeoutMs:
      timeoutSecs !== undefined && Number.isFinite(timeoutSecs) ? timeoutSecs * 1000 : undefined,
    max: maxVal !== undefined && Number.isFinite(maxVal) ? maxVal : undefined,
  };
};

/** Checks whether an HTTP response has known body framing and permits persistent connection reuse. */
export const isKeepAliveEligible = (options: {
  readonly method: string;
  readonly requestConnection: string | undefined;
  readonly responseStatus: number;
  readonly responseHttpVersion: string;
  readonly responseHeaders: NodeHttp.IncomingHttpHeaders;
}): boolean => {
  if (headerHasToken(options.requestConnection, "close")) return false;
  if (headerHasToken(options.responseHeaders.connection, "close")) return false;
  if (
    !isHttp11OrNewer(options.responseHttpVersion) &&
    !headerHasToken(options.responseHeaders.connection, "keep-alive")
  ) {
    return false;
  }
  const status = options.responseStatus;
  if (status === 101) return false;
  if (
    options.method.toUpperCase() === "HEAD" ||
    (status >= 100 && status < 200) ||
    status === 204 ||
    status === 304
  ) {
    return true;
  }
  if (headerHasToken(options.responseHeaders["transfer-encoding"], "chunked")) {
    return true;
  }
  const cl = options.responseHeaders["content-length"];
  return typeof cl === "string" && /^\d+$/.test(cl.trim());
};

/** Duplex socket adapter so `node:http` speaks HTTP/1.1 directly over a binary `WsConn` tunnel. */
class WsTunnelDuplex extends NodeStream.Duplex {
  readonly #ws: WsConn;
  #readWaiter: Deferred.Deferred<void> | undefined = undefined;
  #wroteAny = false;

  constructor(ws: WsConn) {
    super();
    this.#ws = ws;
  }

  resetWriteState(): void {
    this.#wroteAny = false;
  }

  get wroteAny(): boolean {
    return this.#wroteAny;
  }

  #wakeReader(): void {
    const waiter = this.#readWaiter;
    if (waiter !== undefined) {
      this.#readWaiter = undefined;
      Deferred.doneUnsafe(waiter, Effect.void);
    }
  }

  waitForRead(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.destroyed) return Effect.void;
      if (this.#readWaiter === undefined) {
        this.#readWaiter = Deferred.makeUnsafe<void>();
      }
      return Deferred.await(this.#readWaiter);
    });
  }

  override _read(_size: number): void {
    this.#wakeReader();
  }

  override _write(
    chunk: Buffer | Uint8Array | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const data = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
    if (this.#ws.socket.readyState !== WS_OPEN) {
      callback(new Error("agent-device tunnel closed"));
      return;
    }
    this.#wroteAny = true;
    this.#ws.socket.send(data, { binary: true }, (error) => {
      callback(error ?? null);
    });
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.#wakeReader();
    try {
      if (this.#ws.socket.readyState === WS_OPEN || this.#ws.socket.readyState === 0) {
        this.#ws.socket.close(1000, "");
      }
    } catch {}
    callback(error);
  }

  // node:http expects these net.Socket methods on custom connections.
  destroySoon(): void {
    this.destroy();
  }
  setTimeout(_ms: number, _cb?: () => void): this {
    return this;
  }
  setNoDelay(_noDelay?: boolean): this {
    return this;
  }
  setKeepAlive(_enable?: boolean, _delay?: number): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

/** Single-connection `node:http` Agent that keeps one `WsTunnelDuplex` alive across sequential HTTP/1.1 requests. */
class SingleTunnelHttpAgent extends NodeHttp.Agent {
  readonly #duplex: WsTunnelDuplex;
  #issued = false;

  constructor(duplex: WsTunnelDuplex) {
    super({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
    this.#duplex = duplex;
  }

  override createConnection(
    _options: NodeHttp.ClientRequestArgs,
    callback?: (err: Error | null, stream: NodeStream.Duplex) => void,
  ): NodeStream.Duplex | null {
    if (this.#issued || this.#duplex.destroyed) {
      const err = new Error("agent-device tunnel closed");
      if (callback !== undefined) {
        callback(err, this.#duplex);
        return null;
      }
      throw err;
    }
    this.#issued = true;
    return this.#duplex;
  }

  override getName(): string {
    return "tunnel";
  }

  hasFreeSocket(): boolean {
    const free = this.freeSockets.tunnel;
    return (
      free !== undefined && free.includes(this.#duplex as unknown as import("node:net").Socket)
    );
  }
}

interface PooledTunnel {
  readonly leaseId: string;
  readonly deviceId: string;
  readonly agentId: string;
  readonly poolKey: string;
  readonly ws: WsConn;
  readonly duplex: WsTunnelDuplex;
  readonly httpAgent: SingleTunnelHttpAgent;
  pumpFiber: Fiber.Fiber<void, never> | undefined;
  idleTimer: Fiber.Fiber<void, never> | undefined;
  expiresAtMs: number;
  remoteClosed: boolean;
  evicted: boolean;
  closed: boolean;
  inUse: boolean;
}

const concatChunks = (chunks: ReadonlyArray<Uint8Array>, total: number): Uint8Array => {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

const readRequestBodyCapped = Effect.fn("AgentDeviceProxy.readRequestBodyCapped")(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
): Effect.fn.Return<Uint8Array, FarmPayloadTooLarge | FarmBadRequest> {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  const typedStream = Stream.mapError(
    stream,
    (error) =>
      new FarmBadRequest({
        error: `failed to read request body: ${String(error)}`,
        code: "INVALID_REQUEST",
      }),
  );
  yield* Stream.runForEach(typedStream, (chunk) =>
    Effect.sync(() => {
      total += chunk.byteLength;
      if (total <= maxBytes) chunks.push(chunk);
      return total;
    }).pipe(
      Effect.filterOrFail(
        (size) => size <= maxBytes,
        () =>
          new FarmPayloadTooLarge({
            error: `request body exceeds ${maxBytes} bytes`,
            code: "BODY_TOO_LARGE",
          }),
      ),
      Effect.asVoid,
    ),
  );
  return concatChunks(chunks, total);
});

const readIncomingCapped = (
  res: NodeHttp.IncomingMessage,
  maxBytes: number,
): Effect.Effect<Uint8Array, FarmBadGateway> =>
  Effect.callback<Uint8Array, FarmBadGateway>((resume) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    let settled = false;
    const settle = (eff: Effect.Effect<Uint8Array, FarmBadGateway>) => {
      if (settled) return;
      settled = true;
      resume(eff);
    };
    res.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        res.destroy();
        settle(
          Effect.fail(
            new FarmBadGateway({
              error: `upstream response exceeded ${maxBytes} bytes`,
              code: "PROXY_UPSTREAM",
            }),
          ),
        );
        return;
      }
      chunks.push(buf);
    });
    res.once("error", (err) =>
      settle(Effect.fail(new FarmBadGateway({ error: err.message, code: "PROXY_UPSTREAM" }))),
    );
    res.once("end", () => settle(Effect.succeed(new Uint8Array(Buffer.concat(chunks, total)))));
    return Effect.sync(() => {
      settled = true;
      res.destroy();
    });
  });

const copyResponseHeaders = (
  raw: NodeHttp.IncomingHttpHeaders,
): Record<string, string | Array<string>> => {
  const out: Record<string, string | Array<string>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
};

const findBase64Image = (value: unknown): string | undefined => {
  if (!isJsonObject(value)) return undefined;
  for (const key of ["imageBase64", "base64", "png", "image", "data"] as const) {
    const candidate = value[key];
    if (typeof candidate === "string") {
      const clean = candidate.startsWith("data:image/png;base64,")
        ? candidate.slice("data:image/png;base64,".length)
        : candidate.startsWith("data:image/jpeg;base64,")
          ? candidate.slice("data:image/jpeg;base64,".length)
          : candidate;
      if (clean.length > 32) return clean;
    }
  }
  if (value.data !== undefined) return findBase64Image(value.data);
  return undefined;
};

const safeArtifactId = (raw: string): string | undefined => {
  const id = raw.trim();
  if (
    id === "" ||
    id.includes("/") ||
    id.includes("\\") ||
    id.includes("..") ||
    id.includes("?") ||
    id.includes("#") ||
    /\s/.test(id)
  ) {
    return undefined;
  }
  return id;
};

const findArtifactPath = (value: unknown): string | undefined => {
  if (!isJsonObject(value)) return undefined;
  for (const key of ["artifactUrl", "url", "downloadPath", "artifactPath"] as const) {
    const candidate = value[key];
    if (typeof candidate === "string") {
      const idx = candidate.indexOf("/artifacts/");
      if (idx >= 0) return candidate.slice(idx);
    }
  }
  if (typeof value.artifactId === "string") {
    const id = safeArtifactId(value.artifactId);
    if (id !== undefined) return `/artifacts/${id}`;
  }
  if (Array.isArray(value.artifacts)) {
    for (const item of value.artifacts) {
      const nested = findArtifactPath(item);
      if (nested !== undefined) return nested;
      if (isJsonObject(item)) {
        const rawId =
          typeof item.artifactId === "string"
            ? item.artifactId
            : typeof item.id === "string"
              ? item.id
              : undefined;
        if (rawId !== undefined) {
          const id = safeArtifactId(rawId);
          if (id !== undefined) return `/artifacts/${id}`;
        }
      }
    }
  }
  if (value.data !== undefined) return findArtifactPath(value.data);
  return undefined;
};

export interface ForwardBufferedResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | Array<string>>>;
  readonly body: Uint8Array;
}

/**
 * Proxies HTTP/1.1 requests over an agent's `StreamKind.agent_device` tunnel with RPC device
 * pinning, `/rpc/checked` downgrade below 0.21.46, preflight URL rewriting, and concurrency cap.
 */
export class AgentDeviceProxy extends Context.Service<
  AgentDeviceProxy,
  {
    readonly pinForLease: (lease: LeaseRow) => Effect.Effect<Pin, FarmGone>;
    readonly forward: (options: {
      readonly lease: LeaseRow;
      readonly rest: string;
      readonly request: HttpServerRequest.HttpServerRequest;
      readonly bodyOverride?: Uint8Array | undefined;
      readonly publicBase: string | undefined;
      readonly mountPrefix: string;
    }) => Effect.Effect<HttpServerResponse.HttpServerResponse, ProxyFailure>;
    readonly forwardBuffered: (options: {
      readonly lease: LeaseRow;
      readonly method: string;
      readonly rest: string;
      readonly query?: string | undefined;
      readonly headers?: Readonly<Record<string, string | undefined>> | undefined;
      readonly body?: Uint8Array | undefined;
      readonly publicBase: string | undefined;
      readonly mountPrefix: string;
      readonly maxResponseBytes?: number | undefined;
    }) => Effect.Effect<ForwardBufferedResult, ProxyFailure>;
    readonly screenshotViaAgentDevice: (
      lease: LeaseRow,
    ) => Effect.Effect<Uint8Array, FarmBadGateway>;
    readonly evictLease: (leaseId: string) => Effect.Effect<void>;
    readonly evictAgent: (agentId: string) => Effect.Effect<void>;
    readonly idleTunnelCount: (leaseId?: string) => Effect.Effect<number>;
  }
>()("@onicode/devicefarm-core/hub/AgentDeviceProxy") {
  static readonly layer = Layer.effect(
    AgentDeviceProxy,
    Effect.gen(function* () {
      const registry = yield* AgentRegistry;
      const broker = yield* StreamBroker;
      const signals = yield* LeaseSignals;
      const audit = yield* Audit;
      const rpcSem = yield* Semaphore.make(MAX_CONCURRENT_RPCS);
      const poolFibers = yield* FiberSet.make();
      const idleByKey = new Map<string, Array<PooledTunnel>>();
      const activeTunnels = new Set<PooledTunnel>();

      const poolKeyFor = (leaseId: string, deviceId: string): string => `${leaseId}\0${deviceId}`;

      const removeFromIdle = (tunnel: PooledTunnel): void => {
        const list = idleByKey.get(tunnel.poolKey);
        if (list === undefined) return;
        const idx = list.indexOf(tunnel);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) idleByKey.delete(tunnel.poolKey);
      };

      const interruptIfOther = (fiber: Fiber.Fiber<void, never>): Effect.Effect<void> =>
        Effect.suspend(() => (Fiber.getCurrent() === fiber ? Effect.void : Fiber.interrupt(fiber)));

      const cancelIdleTimer = (tunnel: PooledTunnel): Effect.Effect<void> => {
        const timer = tunnel.idleTimer;
        if (timer === undefined) return Effect.void;
        tunnel.idleTimer = undefined;
        return interruptIfOther(timer);
      };

      // Covered by caller / lifecycle eviction spans.
      const closeTunnel = Effect.fnUntraced(function* (tunnel: PooledTunnel) {
        if (tunnel.closed) return;
        tunnel.closed = true;
        tunnel.inUse = false;
        removeFromIdle(tunnel);
        activeTunnels.delete(tunnel);
        yield* cancelIdleTimer(tunnel);
        tunnel.httpAgent.destroy();
        if (!tunnel.duplex.destroyed) {
          tunnel.duplex.destroy();
        }
        yield* tunnel.ws.close(1000, "");
        if (tunnel.pumpFiber !== undefined) {
          yield* interruptIfOther(tunnel.pumpFiber);
        }
      });

      const evictLease = Effect.fn("AgentDeviceProxy.evictLease")(function* (leaseId: string) {
        for (const tunnel of activeTunnels) {
          if (tunnel.leaseId === leaseId) tunnel.evicted = true;
        }
        const toClose: Array<PooledTunnel> = [];
        for (const list of idleByKey.values()) {
          for (const tunnel of list) {
            if (tunnel.leaseId === leaseId) toClose.push(tunnel);
          }
        }
        for (const tunnel of toClose) {
          yield* closeTunnel(tunnel);
        }
      });

      const evictAgent = Effect.fn("AgentDeviceProxy.evictAgent")(function* (agentId: string) {
        for (const tunnel of activeTunnels) {
          if (tunnel.agentId === agentId) tunnel.evicted = true;
        }
        const toClose: Array<PooledTunnel> = [];
        for (const list of idleByKey.values()) {
          for (const tunnel of list) {
            if (tunnel.agentId === agentId) toClose.push(tunnel);
          }
        }
        for (const tunnel of toClose) {
          yield* closeTunnel(tunnel);
        }
      });

      const evictAll = Effect.gen(function* () {
        const toClose: Array<PooledTunnel> = [...activeTunnels];
        for (const list of idleByKey.values()) {
          toClose.push(...list);
        }
        for (const tunnel of toClose) {
          tunnel.evicted = true;
          yield* closeTunnel(tunnel);
        }
      });

      yield* signals.onEnd((leaseId) => evictLease(leaseId));
      yield* registry.onDisconnect((agentId) => evictAgent(agentId));
      yield* Effect.addFinalizer(() => evictAll);

      const idleTunnelCount = (leaseId?: string): Effect.Effect<number> =>
        Effect.sync(() => {
          let count = 0;
          for (const list of idleByKey.values()) {
            for (const tunnel of list) {
              if (leaseId === undefined || tunnel.leaseId === leaseId) count += 1;
            }
          }
          return count;
        });

      const pinForLease = Effect.fn("AgentDeviceProxy.pinForLease")(function* (
        lease: LeaseRow,
      ): Effect.fn.Return<Pin, FarmGone> {
        const device = yield* registry.getDevice(lease.device_id);
        if (device === undefined) {
          return yield* new FarmGone({ error: "device is gone", code: "DEVICE_GONE" });
        }
        const override = yield* registry.getLeaseTarget(lease.id);
        let udidOrSerial: string | undefined;
        if (override?.serial !== undefined && override.serial !== "") {
          udidOrSerial = override.serial;
        } else if (device.info.platform === "ios" && device.info.kind === "virtual") {
          const propUdid = device.info.props.udid?.trim();
          if (propUdid !== undefined && propUdid !== "") {
            udidOrSerial = propUdid;
          } else if (device.info.driver === "vphone") {
            udidOrSerial = undefined;
          } else if (looksLikeIosUdid(device.info.serial)) {
            udidOrSerial = device.info.serial;
          }
        } else {
          udidOrSerial = device.info.serial;
        }
        const rawSet =
          device.info.platform === "ios"
            ? (override?.simctlDeviceSet ?? device.info.props.simctl_device_set)?.trim()
            : undefined;
        return {
          platform: device.info.platform,
          udidOrSerial,
          name: device.info.name,
          iosSimulatorDeviceSet: rawSet !== undefined && rawSet !== "" ? rawSet : undefined,
        };
      });

      const resolveUpstreamRest = Effect.fn("AgentDeviceProxy.resolveUpstreamRest")(function* (
        lease: LeaseRow,
        method: string,
        rest: string,
      ) {
        if (rest !== "rpc/checked" || method !== "POST") return rest;
        const agentId = yield* registry.agentForDevice(lease.device_id);
        const info = agentId === undefined ? undefined : yield* registry.getAgentInfo(agentId);
        return supportsCheckedRpc(info?.agentDeviceVersion) ? rest : "rpc";
      });

      type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

      const openTunnel = Effect.fn("AgentDeviceProxy.openTunnel")(function* (
        lease: LeaseRow,
        restore?: Restore,
      ): Effect.fn.Return<PooledTunnel, FarmBadGateway> {
        return yield* Effect.uninterruptibleMask((innerRestore) =>
          Effect.gen(function* () {
            const runInterruptible = restore ?? innerRestore;
            const agentId = (yield* registry.agentForDevice(lease.device_id)) ?? "";
            const ws = yield* runInterruptible(
              broker
                .openStream(lease.device_id, {
                  kind: "agent_device",
                  lease_id: lease.id,
                })
                .pipe(
                  Effect.mapError(
                    (err) => new FarmBadGateway({ error: err.message, code: "AGENT_OFFLINE" }),
                  ),
                ),
            );
            const duplex = new WsTunnelDuplex(ws);
            const httpAgent = new SingleTunnelHttpAgent(duplex);
            const poolKey = poolKeyFor(lease.id, lease.device_id);
            const nowMs = yield* Clock.currentTimeMillis;

            const tunnel: PooledTunnel = {
              leaseId: lease.id,
              deviceId: lease.device_id,
              agentId,
              poolKey,
              ws,
              duplex,
              httpAgent,
              pumpFiber: undefined,
              idleTimer: undefined,
              expiresAtMs: nowMs + POOL_IDLE_TTL_MS,
              remoteClosed: false,
              evicted: false,
              closed: false,
              inUse: true,
            };

            tunnel.pumpFiber = yield* FiberSet.run(
              poolFibers,
              Effect.gen(function* () {
                while (true) {
                  const msg = yield* Queue.take(ws.messages).pipe(Effect.option);
                  if (Option.isNone(msg)) {
                    tunnel.remoteClosed = true;
                    if (!duplex.destroyed) {
                      if (tunnel.inUse) {
                        duplex.push(null);
                      } else {
                        duplex.destroy();
                      }
                    }
                    if (!tunnel.inUse) {
                      yield* closeTunnel(tunnel);
                    }
                    break;
                  }
                  if (msg.value._tag === "Binary" && !duplex.destroyed) {
                    if (!tunnel.inUse) {
                      // Unsolicited bytes on an idle HTTP/1.1 tunnel desynchronize framing.
                      tunnel.remoteClosed = true;
                      yield* closeTunnel(tunnel);
                      break;
                    }
                    if (!duplex.push(msg.value.data)) {
                      yield* duplex.waitForRead();
                    }
                  }
                }
              }),
            );
            activeTunnels.add(tunnel);
            return tunnel;
          }),
        );
      });

      const borrowTunnel = Effect.fn("AgentDeviceProxy.borrowTunnel")(function* (
        lease: LeaseRow,
        restore?: Restore,
      ): Effect.fn.Return<
        { readonly tunnel: PooledTunnel; readonly fromPool: boolean },
        FarmBadGateway
      > {
        const key = poolKeyFor(lease.id, lease.device_id);
        const reused = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            while (true) {
              const list = idleByKey.get(key);
              const candidate = list?.pop();
              if (candidate === undefined) return undefined;
              if (list !== undefined && list.length === 0) idleByKey.delete(key);
              yield* cancelIdleTimer(candidate);
              if (
                !candidate.closed &&
                !candidate.evicted &&
                !candidate.remoteClosed &&
                nowMs < candidate.expiresAtMs &&
                candidate.ws.socket.readyState === WS_OPEN &&
                !candidate.duplex.destroyed &&
                !candidate.duplex.readableEnded &&
                !candidate.duplex.writableEnded &&
                candidate.httpAgent.hasFreeSocket()
              ) {
                candidate.inUse = true;
                activeTunnels.add(candidate);
                return candidate;
              }
              yield* closeTunnel(candidate);
            }
          }),
        );
        if (reused !== undefined) {
          return { tunnel: reused, fromPool: true };
        }
        const fresh = yield* openTunnel(lease, restore);
        return { tunnel: fresh, fromPool: false };
      });

      const waitForSocketFree = (tunnel: PooledTunnel): Effect.Effect<boolean> =>
        Effect.callback<boolean>((resume) => {
          if (tunnel.httpAgent.hasFreeSocket()) {
            resume(Effect.succeed(true));
            return;
          }
          if (tunnel.duplex.destroyed || tunnel.remoteClosed) {
            resume(Effect.succeed(false));
            return;
          }
          let settled = false;
          let timer: ReturnType<typeof setImmediate> | undefined = undefined;
          const done = (ok: boolean) => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearImmediate(timer);
            tunnel.duplex.removeListener("free", onFree);
            tunnel.duplex.removeListener("close", onClose);
            tunnel.duplex.removeListener("error", onClose);
            resume(Effect.succeed(ok));
          };
          const onFree = () => {
            if (tunnel.httpAgent.hasFreeSocket()) {
              done(true);
              return;
            }
            timer = setImmediate(() => done(tunnel.httpAgent.hasFreeSocket()));
          };
          const onClose = () => done(false);
          tunnel.duplex.once("free", onFree);
          tunnel.duplex.once("close", onClose);
          tunnel.duplex.once("error", onClose);
          return Effect.sync(() => {
            settled = true;
            if (timer !== undefined) clearImmediate(timer);
            tunnel.duplex.removeListener("free", onFree);
            tunnel.duplex.removeListener("close", onClose);
            tunnel.duplex.removeListener("error", onClose);
          });
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(SOCKET_FREE_WAIT_MS),
            orElse: () => Effect.succeed(false),
          }),
        );

      const releaseTunnel = Effect.fn("AgentDeviceProxy.releaseTunnel")(function* (
        tunnel: PooledTunnel,
        options: {
          readonly req: NodeHttp.ClientRequest;
          readonly res: NodeHttp.IncomingMessage;
          readonly keepAliveEligible: boolean;
          readonly cleanEnd: boolean;
        },
      ) {
        if (
          !options.cleanEnd ||
          !options.keepAliveEligible ||
          tunnel.evicted ||
          tunnel.closed ||
          tunnel.remoteClosed
        ) {
          yield* closeTunnel(tunnel);
          return;
        }
        const directives = parseKeepAliveDirectives(options.res.headers["keep-alive"]);
        if (directives.max !== undefined && directives.max <= 1) {
          yield* closeTunnel(tunnel);
          return;
        }
        if (directives.timeoutMs !== undefined && directives.timeoutMs <= 1_000) {
          yield* closeTunnel(tunnel);
          return;
        }
        const idleTtlMs =
          directives.timeoutMs === undefined
            ? POOL_IDLE_TTL_MS
            : Math.min(POOL_IDLE_TTL_MS, Math.max(1_000, directives.timeoutMs - 500));

        const socketFree = tunnel.httpAgent.hasFreeSocket()
          ? true
          : yield* waitForSocketFree(tunnel);
        const leaseStillActive = yield* signals.isActive(tunnel.leaseId);
        if (
          !socketFree ||
          !leaseStillActive ||
          tunnel.evicted ||
          tunnel.closed ||
          tunnel.remoteClosed ||
          tunnel.ws.socket.readyState !== WS_OPEN ||
          tunnel.duplex.destroyed ||
          tunnel.duplex.readableEnded ||
          tunnel.duplex.writableEnded ||
          !tunnel.httpAgent.hasFreeSocket()
        ) {
          yield* closeTunnel(tunnel);
          return;
        }

        while (true) {
          const existing = idleByKey.get(tunnel.poolKey);
          if (existing === undefined || existing.length < POOL_MAX_IDLE_PER_LEASE) break;
          const oldest = existing.shift();
          if (existing.length === 0) idleByKey.delete(tunnel.poolKey);
          if (oldest !== undefined) yield* closeTunnel(oldest);
        }

        const nowMs = yield* Clock.currentTimeMillis;
        if (
          tunnel.evicted ||
          tunnel.closed ||
          tunnel.remoteClosed ||
          tunnel.ws.socket.readyState !== WS_OPEN ||
          tunnel.duplex.destroyed ||
          tunnel.duplex.readableEnded ||
          tunnel.duplex.writableEnded ||
          !tunnel.httpAgent.hasFreeSocket()
        ) {
          yield* closeTunnel(tunnel);
          return;
        }

        tunnel.inUse = false;
        activeTunnels.delete(tunnel);
        tunnel.expiresAtMs = nowMs + idleTtlMs;
        const list = idleByKey.get(tunnel.poolKey) ?? [];
        list.push(tunnel);
        idleByKey.set(tunnel.poolKey, list);
        const timer = yield* FiberSet.run(
          poolFibers,
          Effect.sleep(Duration.millis(idleTtlMs)).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                tunnel.inUse || tunnel.closed ? Effect.void : closeTunnel(tunnel),
              ),
            ),
          ),
        );
        if (tunnel.inUse || tunnel.closed || tunnel.evicted || tunnel.idleTimer !== undefined) {
          yield* interruptIfOther(timer);
        } else {
          tunnel.idleTimer = timer;
        }
      });

      const sendOverTunnel = Effect.fn("AgentDeviceProxy.sendOverTunnel")(function* (options: {
        readonly tunnel: PooledTunnel;
        readonly method: string;
        readonly path: string;
        readonly headers: Record<string, string>;
        readonly bodyBytes: Uint8Array | undefined;
        readonly bodyStream: Stream.Stream<Uint8Array, HttpServerError.HttpServerError> | undefined;
      }): Effect.fn.Return<
        {
          readonly req: NodeHttp.ClientRequest;
          readonly res: NodeHttp.IncomingMessage;
          readonly stopWriter: Effect.Effect<void>;
        },
        FarmBadGateway
      > {
        options.tunnel.duplex.resetWriteState();
        const req = NodeHttp.request({
          agent: options.tunnel.httpAgent,
          host: "127.0.0.1",
          method: options.method,
          path: options.path,
          headers: options.headers,
        });

        const responseEffect = Effect.callback<NodeHttp.IncomingMessage, FarmBadGateway>(
          (resume) => {
            let settled = false;
            const settle = (eff: Effect.Effect<NodeHttp.IncomingMessage, FarmBadGateway>) => {
              if (settled) return;
              settled = true;
              resume(eff);
            };
            req.once("response", (res) => settle(Effect.succeed(res)));
            req.on("error", (err) =>
              settle(
                Effect.fail(new FarmBadGateway({ error: err.message, code: "PROXY_UPSTREAM" })),
              ),
            );
            return Effect.sync(() => {
              settled = true;
              req.destroy();
            });
          },
        );

        let writerFiber: Fiber.Fiber<void, never> | undefined = undefined;
        if (options.bodyBytes !== undefined) {
          req.end(options.bodyBytes);
        } else if (options.bodyStream !== undefined) {
          const bodyStream = options.bodyStream;
          writerFiber = yield* Effect.gen(function* () {
            yield* Stream.runForEach(bodyStream, (chunk) =>
              Effect.callback<void, "closed">((resume) => {
                if (req.destroyed || req.writableEnded) {
                  resume(Effect.fail("closed" as const));
                  return;
                }
                let settled = false;
                const finish = (eff: Effect.Effect<void, "closed">) => {
                  if (settled) return;
                  settled = true;
                  req.removeListener("drain", onDrain);
                  req.removeListener("error", onError);
                  req.removeListener("close", onClose);
                  resume(eff);
                };
                const onDrain = () => finish(Effect.void);
                const onError = () => finish(Effect.fail("closed" as const));
                const onClose = () => finish(Effect.fail("closed" as const));
                if (req.write(chunk)) {
                  resume(Effect.void);
                  return;
                }
                req.once("drain", onDrain);
                req.once("error", onError);
                req.once("close", onClose);
                return Effect.sync(() => {
                  settled = true;
                  req.removeListener("drain", onDrain);
                  req.removeListener("error", onError);
                  req.removeListener("close", onClose);
                });
              }),
            ).pipe(Effect.ignore);
            if (!req.destroyed && !req.writableEnded) req.end();
          }).pipe(Effect.forkChild);
        } else {
          req.end();
        }

        const stopWriter = writerFiber === undefined ? Effect.void : Fiber.interrupt(writerFiber);

        const res = yield* responseEffect.pipe(
          Effect.onError(() => stopWriter),
          Effect.onInterrupt(() => stopWriter),
        );

        return { req, res, stopWriter };
      });

      const prepareUpstreamHeaders = (
        incoming: Readonly<Record<string, string | undefined>>,
        proxyToken: string,
        contentLength: number | undefined,
        hasBody: boolean,
        connectionHeader: "keep-alive" | "close",
      ): Record<string, string> => {
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(incoming)) {
          if (value === undefined) continue;
          const lower = key.toLowerCase();
          if (HOP_BY_HOP.has(lower)) continue;
          headers[lower] = value;
        }
        headers.host = "127.0.0.1";
        headers.authorization = `Bearer ${proxyToken}`;
        headers[AgentDeviceHeader.token] = proxyToken;
        headers.connection = connectionHeader;
        if (!hasBody) {
          delete headers["content-length"];
          delete headers["transfer-encoding"];
        } else if (contentLength !== undefined) {
          headers["content-length"] = String(contentLength);
        }
        return headers;
      };

      const forwardCore = Effect.fn("AgentDeviceProxy.forwardCore")(function* (options: {
        readonly lease: LeaseRow;
        readonly method: string;
        readonly rest: string;
        readonly query: string;
        readonly headers: Readonly<Record<string, string | undefined>>;
        readonly bodyBytes: Uint8Array | undefined;
        readonly bodyStream: Stream.Stream<Uint8Array, HttpServerError.HttpServerError> | undefined;
        readonly publicBase: string | undefined;
        readonly mountPrefix: string;
      }): Effect.fn.Return<HttpServerResponse.HttpServerResponse, ProxyFailure> {
        const proxyToken = options.lease.agent_device_token;
        if (proxyToken === null) {
          return yield* new FarmBadRequest({
            error: "lease was not created with agent_device enabled",
            code: "AGENT_DEVICE_DISABLED",
          });
        }

        const method = options.method.toUpperCase();
        if (options.rest === "rpc/checked" && method === "POST") {
          const problem = rpcProtocolHeaderProblem(options.headers[AgentDeviceHeader.rpcProtocol]);
          if (problem !== undefined) {
            return yield* new FarmBadRequest({
              error: problem,
              code: "UNSUPPORTED_RPC_PROTOCOL",
            });
          }
        }

        const isRpc =
          (options.rest === "rpc" || options.rest === "rpc/checked") && method === "POST";
        const isPreflight = options.rest === "upload/preflight" && method === "POST";

        const run = Effect.gen(function* () {
          const upstreamRest = yield* resolveUpstreamRest(options.lease, method, options.rest);
          let bodyBytes = isIdempotentMethod(method) ? undefined : options.bodyBytes;
          let bodyStream = isIdempotentMethod(method) ? undefined : options.bodyStream;

          if (isRpc) {
            const pin = yield* pinForLease(options.lease);
            const raw =
              bodyBytes !== undefined
                ? bodyBytes
                : bodyStream !== undefined
                  ? yield* readRequestBodyCapped(bodyStream, MAX_RPC_BYTES)
                  : new Uint8Array(0);
            if (raw.byteLength > MAX_RPC_BYTES) {
              return yield* new FarmPayloadTooLarge({
                error: `request body exceeds ${MAX_RPC_BYTES} bytes`,
                code: "BODY_TOO_LARGE",
              });
            }
            const pinned = pinRpc(raw, pin);
            if (!pinned.ok) {
              yield* audit.system(
                "agent_device.refused",
                options.lease.device_id,
                options.lease.id,
                pinned.error,
              );
              return yield* new FarmForbidden({ error: pinned.error, code: "RPC_REFUSED" });
            }
            bodyBytes = pinned.bytes;
            bodyStream = undefined;
          }

          const path =
            upstreamRest === ""
              ? `/agent-device${options.query}`
              : `/agent-device/${upstreamRest}${options.query}`;
          if (/[\r\n]/.test(path)) {
            return yield* new FarmBadRequest({ error: "bad path", code: "BAD_PATH" });
          }

          const clientWantsClose = headerHasToken(
            findHeaderCaseInsensitive(options.headers, "connection"),
            "close",
          );
          const hasBody = bodyBytes !== undefined || bodyStream !== undefined;
          const upstreamHeaders = prepareUpstreamHeaders(
            options.headers,
            proxyToken,
            bodyBytes?.byteLength,
            hasBody,
            clientWantsClose ? "close" : "keep-alive",
          );

          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              let borrowed = yield* borrowTunnel(options.lease, restore);
              let sent = yield* restore(
                sendOverTunnel({
                  tunnel: borrowed.tunnel,
                  method,
                  path,
                  headers: upstreamHeaders,
                  bodyBytes,
                  bodyStream,
                }),
              ).pipe(
                Effect.onInterrupt(() => closeTunnel(borrowed.tunnel)),
                Effect.result,
              );

              if (sent._tag === "Failure") {
                const canRetry =
                  borrowed.fromPool &&
                  bodyStream === undefined &&
                  (isIdempotentMethod(method) || !borrowed.tunnel.duplex.wroteAny);
                yield* closeTunnel(borrowed.tunnel);
                if (!canRetry) {
                  return yield* sent.failure;
                }
                const fresh = yield* openTunnel(options.lease, restore);
                borrowed = { tunnel: fresh, fromPool: false };
                sent = yield* restore(
                  sendOverTunnel({
                    tunnel: borrowed.tunnel,
                    method,
                    path,
                    headers: upstreamHeaders,
                    bodyBytes,
                    bodyStream: undefined,
                  }),
                ).pipe(
                  Effect.onInterrupt(() => closeTunnel(borrowed.tunnel)),
                  Effect.result,
                );
                if (sent._tag === "Failure") {
                  yield* closeTunnel(borrowed.tunnel);
                  return yield* sent.failure;
                }
              }

              const tunnel = borrowed.tunnel;
              const { req, res, stopWriter } = sent.success;
              const status = res.statusCode ?? 502;
              const respHeaders = copyResponseHeaders(res.headers);
              const keepAliveEligible = isKeepAliveEligible({
                method,
                requestConnection: upstreamHeaders.connection,
                responseStatus: status,
                responseHttpVersion: res.httpVersion,
                responseHeaders: res.headers,
              });

              let finished = false;
              const finish = (cleanEnd: boolean): Effect.Effect<void> =>
                Effect.suspend(() => {
                  if (finished) return Effect.void;
                  finished = true;
                  return Effect.uninterruptible(
                    Effect.andThen(
                      stopWriter,
                      releaseTunnel(tunnel, { req, res, keepAliveEligible, cleanEnd }),
                    ),
                  );
                });

              if (
                isPreflight &&
                status >= 200 &&
                status < 300 &&
                options.publicBase !== undefined
              ) {
                const raw = yield* restore(readIncomingCapped(res, MAX_PREFLIGHT_RESP_BYTES)).pipe(
                  Effect.onExit((exit) => finish(Exit.isSuccess(exit) && res.complete)),
                );
                const rewritten = rewritePreflightUploadUrl(
                  raw,
                  options.publicBase,
                  options.mountPrefix,
                );
                delete respHeaders["content-length"];
                return HttpServerResponse.uint8Array(rewritten, {
                  status,
                  headers: respHeaders,
                });
              }

              res.pause();
              let transferred = false;
              const maybeScope = yield* Effect.serviceOption(Scope.Scope);
              if (Option.isSome(maybeScope)) {
                yield* Scope.addFinalizer(
                  maybeScope.value,
                  Effect.suspend(() => (transferred ? Effect.void : finish(false))),
                );
              }

              const chunkStream = Stream.unwrap(
                Effect.gen(function* () {
                  transferred = true;
                  const buffered: Array<Uint8Array> = [];
                  let ended = false;
                  let cleanEnd = false;
                  let errored = false;
                  let paused = true;
                  let waiter: Deferred.Deferred<void> | undefined = undefined;
                  const wake = () => {
                    const current = waiter;
                    if (current !== undefined) {
                      waiter = undefined;
                      Deferred.doneUnsafe(current, Effect.void);
                    }
                  };
                  const onData = (chunk: Buffer | string) => {
                    const bytes =
                      typeof chunk === "string"
                        ? utf8Encoder.encode(chunk)
                        : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                    buffered.push(bytes);
                    if (!paused && buffered.length >= RESPONSE_HIGH_WATER) {
                      paused = true;
                      res.pause();
                    }
                    wake();
                  };
                  const onEnd = () => {
                    if (!errored) cleanEnd = true;
                    ended = true;
                    wake();
                  };
                  const onError = () => {
                    errored = true;
                    ended = true;
                    wake();
                  };
                  const onClose = () => {
                    ended = true;
                    wake();
                  };
                  yield* Effect.addFinalizer(() =>
                    Effect.gen(function* () {
                      ended = true;
                      res.removeListener("data", onData);
                      res.removeListener("end", onEnd);
                      res.removeListener("close", onClose);
                      res.removeListener("error", onError);
                      wake();
                      yield* finish(cleanEnd && !errored && res.complete);
                    }),
                  );
                  res.on("data", onData);
                  res.once("end", onEnd);
                  res.once("close", onClose);
                  res.once("error", onError);
                  if (res.readableEnded || res.destroyed) {
                    if (res.readableEnded && res.complete && res.errored === null) {
                      cleanEnd = true;
                    }
                    ended = true;
                  } else {
                    paused = false;
                    res.resume();
                  }

                  const pullNext: Effect.Effect<Option.Option<Uint8Array>> = Effect.suspend(() => {
                    const next = buffered.shift();
                    if (next !== undefined) {
                      if (paused && !ended && buffered.length <= RESPONSE_LOW_WATER) {
                        paused = false;
                        res.resume();
                      }
                      if (ended && buffered.length === 0) {
                        return Effect.as(
                          finish(cleanEnd && !errored && res.complete),
                          Option.some(next),
                        );
                      }
                      return Effect.succeedSome(next);
                    }
                    if (ended) {
                      return Effect.as(finish(cleanEnd && !errored && res.complete), Option.none());
                    }
                    if (waiter === undefined) {
                      waiter = Deferred.makeUnsafe<void>();
                    }
                    return Effect.flatMap(Deferred.await(waiter), () => pullNext);
                  });

                  return Stream.unfold(undefined, () =>
                    Effect.map(pullNext, (next) =>
                      Option.isSome(next) ? ([next.value, undefined] as const) : undefined,
                    ),
                  );
                }),
              );

              return HttpServerResponse.stream(chunkStream, {
                status,
                headers: respHeaders,
              });
            }),
          );
        });

        return isRpc ? yield* rpcSem.withPermit(run) : yield* run;
      });

      const forward = Effect.fn("AgentDeviceProxy.forward")(function* (options: {
        readonly lease: LeaseRow;
        readonly rest: string;
        readonly request: HttpServerRequest.HttpServerRequest;
        readonly bodyOverride?: Uint8Array | undefined;
        readonly publicBase: string | undefined;
        readonly mountPrefix: string;
      }): Effect.fn.Return<HttpServerResponse.HttpServerResponse, ProxyFailure> {
        const queryAt = options.request.url.indexOf("?");
        const query = queryAt < 0 ? "" : options.request.url.slice(queryAt);
        return yield* forwardCore({
          lease: options.lease,
          method: options.request.method,
          rest: options.rest,
          query,
          headers: options.request.headers,
          bodyBytes: options.bodyOverride,
          bodyStream: options.bodyOverride === undefined ? options.request.stream : undefined,
          publicBase: options.publicBase,
          mountPrefix: options.mountPrefix,
        });
      });

      const forwardBuffered = Effect.fn("AgentDeviceProxy.forwardBuffered")(function* (options: {
        readonly lease: LeaseRow;
        readonly method: string;
        readonly rest: string;
        readonly query?: string | undefined;
        readonly headers?: Readonly<Record<string, string | undefined>> | undefined;
        readonly body?: Uint8Array | undefined;
        readonly publicBase: string | undefined;
        readonly mountPrefix: string;
        readonly maxResponseBytes?: number | undefined;
      }): Effect.fn.Return<ForwardBufferedResult, ProxyFailure> {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const response = yield* forwardCore({
              lease: options.lease,
              method: options.method,
              rest: options.rest,
              query: options.query ?? "",
              headers: options.headers ?? {},
              bodyBytes: options.body ?? new Uint8Array(0),
              bodyStream: undefined,
              publicBase: options.publicBase,
              mountPrefix: options.mountPrefix,
            });
            const maxBytes = options.maxResponseBytes ?? MAX_FRAME_BYTES;
            let body: Uint8Array;
            if (response.body._tag === "Uint8Array") {
              body = response.body.body;
            } else if (response.body._tag === "Stream") {
              body = yield* readRequestBodyCapped(response.body.stream, maxBytes).pipe(
                Effect.mapError(
                  (err) => new FarmBadGateway({ error: err.error, code: "PROXY_UPSTREAM" }),
                ),
              );
            } else {
              body = new Uint8Array(0);
            }
            return {
              status: response.status,
              headers: response.headers as Readonly<Record<string, string | Array<string>>>,
              body,
            };
          }),
        );
      });

      const screenshotViaAgentDevice = Effect.fn("AgentDeviceProxy.screenshotViaAgentDevice")(
        function* (lease: LeaseRow): Effect.fn.Return<Uint8Array, FarmBadGateway> {
          const mountPrefix = `/v1/leases/${lease.id}/agent-device`;
          const resp = yield* forwardBuffered({
            lease,
            method: "POST",
            rest: "rpc",
            headers: { "content-type": "application/json" },
            body: SCREENSHOT_RPC_BODY,
            publicBase: undefined,
            mountPrefix,
            maxResponseBytes: MAX_FRAME_BYTES,
          }).pipe(
            Effect.mapError(
              (err) => new FarmBadGateway({ error: err.error, code: "SCREENSHOT_FAILED" }),
            ),
          );
          if (resp.status < 200 || resp.status >= 300) {
            return yield* new FarmBadGateway({
              error: `agent-device screenshot returned ${resp.status}`,
              code: "SCREENSHOT_FAILED",
            });
          }
          const text = yield* Effect.try({
            try: () => utf8Decoder.decode(resp.body),
            catch: (error) =>
              new FarmBadGateway({
                error: error instanceof Error ? error.message : String(error),
                code: "SCREENSHOT_FAILED",
              }),
          });
          const parsed = yield* decodeJsonString(text).pipe(
            Effect.mapError(
              (error) =>
                new FarmBadGateway({
                  error: error.message,
                  code: "SCREENSHOT_FAILED",
                }),
            ),
          );
          const result =
            isJsonObject(parsed) && parsed.result !== undefined ? parsed.result : parsed;
          const b64 = findBase64Image(result);
          if (b64 !== undefined) {
            const decoded = Buffer.from(b64.trim(), "base64");
            if (decoded.byteLength > 0) return new Uint8Array(decoded);
          }
          const artifactPath = findArtifactPath(result);
          if (artifactPath !== undefined) {
            const trimmed = artifactPath.replace(/^\/+/, "").replace(/^agent-device\//, "");
            const qIdx = trimmed.indexOf("?");
            const restPath = qIdx < 0 ? trimmed : trimmed.slice(0, qIdx);
            const query = qIdx < 0 ? "" : trimmed.slice(qIdx);
            const artResp = yield* forwardBuffered({
              lease,
              method: "GET",
              rest: restPath,
              query,
              publicBase: undefined,
              mountPrefix,
              maxResponseBytes: MAX_FRAME_BYTES,
            }).pipe(
              Effect.mapError(
                (err) => new FarmBadGateway({ error: err.error, code: "SCREENSHOT_FAILED" }),
              ),
            );
            if (artResp.status >= 200 && artResp.status < 300 && artResp.body.byteLength > 0) {
              return artResp.body;
            }
          }
          return yield* new FarmBadGateway({
            error: "agent-device screenshot response did not contain image bytes or artifact link",
            code: "SCREENSHOT_FAILED",
          });
        },
      );

      return AgentDeviceProxy.of({
        pinForLease,
        forward,
        forwardBuffered,
        screenshotViaAgentDevice,
        evictLease,
        evictAgent,
        idleTunnelCount,
      });
    }),
  );
}
