// @effect-diagnostics nodeBuiltinImport:off - A raw socket is the only HTTP client no proxy variable can redirect.
import * as NodeBuffer from "node:buffer";
import * as NodeNet from "node:net";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { DiscoveryError, NoPageTarget } from "./errors.ts";
import { isJsonObject } from "./json.ts";

/**
 * Chrome's plain-HTTP debug endpoint (`/json`, `/json/version`), spoken over a raw socket so no
 * ambient `HTTP_PROXY` can route a loopback request through a proxy (reqwest did; Bun's fetch does).
 */

export const DISCOVERY_TIMEOUT_MS = 5_000;
const MAX_REPLY_BYTES = 32 * 1024 * 1024;

export interface VersionInfo {
  readonly browser: string;
  readonly protocolVersion: string;
  readonly userAgent?: string;
  readonly webSocketDebuggerUrl?: string;
}

export interface TargetInfo {
  readonly id: string;
  readonly type: string;
  readonly url: string;
  readonly title: string;
  readonly attached: boolean;
  readonly webSocketDebuggerUrl?: string;
}

const ENDPOINT_PATH_ERROR =
  "OBU_ENDPOINT_PATH must be a path such as /k/<token>: segments of letters, digits, '-', '_', '.' or '~'";
const SEGMENT = /^[A-Za-z0-9\-_.~]+$/;

/**
 * The path prefix a host application serves its debug endpoint under (`OBU_ENDPOINT_PATH`):
 * empty when unset, the normalized prefix when it is plain segments, else why it is not.
 */
export const parseEndpointPath = (raw: string | undefined): Result.Result<string, string> => {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return Result.succeed("");
  const path = trimmed.replace(/\/+$/, "");
  const plain =
    path.startsWith("/") &&
    NodeBuffer.Buffer.byteLength(path, "utf8") <= 256 &&
    path
      .slice(1)
      .split("/")
      .every((segment) => segment !== "." && segment !== ".." && SEGMENT.test(segment));
  return plain ? Result.succeed(path) : Result.fail(ENDPOINT_PATH_ERROR);
};

/** `host:port` followed by the endpoint path prefix. */
export const endpointBase = (host: string, port: number, endpointPath = ""): string =>
  `${host}:${port}${endpointPath}`;

interface Endpoint {
  /** `host:port`, the only part an error may show. */
  readonly display: string;
  readonly host: string;
  readonly port: number;
  readonly prefix: string;
}

const parseBase = (base: string): Endpoint | undefined => {
  const slash = base.indexOf("/");
  const authority = slash === -1 ? base : base.slice(0, slash);
  const prefix = slash === -1 ? "" : base.slice(slash);
  const colon = authority.lastIndexOf(":");
  if (colon <= 0) return undefined;
  const port = Number(authority.slice(colon + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const host = authority.slice(0, colon).replace(/^\[(.*)\]$/, "$1");
  return { display: authority, host, port, prefix };
};

interface HttpReply {
  readonly status: number;
  readonly body: Buffer;
}

const dechunk = (body: Buffer): Buffer | undefined => {
  const parts: Array<Buffer> = [];
  let offset = 0;
  while (offset < body.length) {
    const lineEnd = body.indexOf("\r\n", offset);
    if (lineEnd === -1) return undefined;
    const size = Number.parseInt(
      body.subarray(offset, lineEnd).toString("latin1").split(";")[0] ?? "",
      16,
    );
    if (!Number.isFinite(size) || size < 0) return undefined;
    if (size === 0) return NodeBuffer.Buffer.concat(parts);
    const start = lineEnd + 2;
    if (start + size > body.length) return undefined;
    parts.push(body.subarray(start, start + size));
    offset = start + size + 2;
  }
  return undefined;
};

const parseReply = (raw: Buffer, requireFraming = false): HttpReply | undefined => {
  const headerEnd = raw.indexOf("\r\n\r\n");
  if (headerEnd === -1) return undefined;
  const lines = raw.subarray(0, headerEnd).toString("latin1").split("\r\n");
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? "")?.[1];
  if (status === undefined) return undefined;
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0)
      headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  let body = raw.subarray(headerEnd + 4);
  if (headers.get("transfer-encoding")?.toLowerCase().includes("chunked") === true) {
    const decoded = dechunk(body);
    if (decoded === undefined) return undefined;
    body = decoded;
  } else {
    const rawLength = headers.get("content-length");
    if (rawLength !== undefined && /^\d+$/.test(rawLength)) {
      const length = Number(rawLength);
      if (!Number.isSafeInteger(length)) return undefined;
      if (body.length < length) return undefined;
      body = body.subarray(0, length);
    } else if (requireFraming) {
      return undefined;
    }
  }
  return { status: Number(status), body };
};

const tryParseCompleteReply = (raw: Buffer): HttpReply | undefined => parseReply(raw, true);

const httpGet = (endpoint: Endpoint, path: string, operation: string) => {
  const failure = (reason: string, status?: number) =>
    new DiscoveryError({
      endpoint: endpoint.display,
      operation,
      reason,
      ...(status === undefined ? {} : { status }),
    });
  return Effect.callback<HttpReply, DiscoveryError>((resume) => {
    const chunks: Array<Buffer> = [];
    let received = 0;
    let settled = false;
    const socket = NodeNet.connect({ host: endpoint.host, port: endpoint.port });
    const deliverReply = (reply: HttpReply) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (reply.status < 200 || reply.status > 299) {
        return resume(Effect.fail(failure("the endpoint refused the request", reply.status)));
      }
      resume(Effect.succeed(reply));
    };
    socket.on("connect", () => {
      socket.write(
        `GET ${endpoint.prefix}${path} HTTP/1.1\r\nHost: ${endpoint.display}\r\nAccept: application/json\r\nConnection: close\r\n\r\n`,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      received += chunk.length;
      if (received > MAX_REPLY_BYTES) {
        settled = true;
        socket.destroy();
        resume(Effect.fail(failure("the reply is too large")));
        return;
      }
      chunks.push(chunk);
      // Chrome ignores Connection: close on /json/*; resolve as soon as framing is complete.
      const complete = tryParseCompleteReply(NodeBuffer.Buffer.concat(chunks));
      if (complete !== undefined) deliverReply(complete);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      resume(Effect.fail(failure(error.code ?? "connection failed")));
    });
    socket.on("end", () => {
      if (settled) return;
      const reply = parseReply(NodeBuffer.Buffer.concat(chunks));
      if (reply === undefined) {
        settled = true;
        return resume(Effect.fail(failure("malformed HTTP reply")));
      }
      deliverReply(reply);
    });
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(DISCOVERY_TIMEOUT_MS),
      orElse: () => Effect.fail(failure(`no reply within ${DISCOVERY_TIMEOUT_MS / 1000}s`)),
    }),
  );
};

const decodeJsonText = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));

// Untraced: each public discovery call carries the span.
const getJson = Effect.fnUntraced(function* (base: string, path: string, operation: string) {
  const endpoint = parseBase(base);
  if (endpoint === undefined) {
    return yield* new DiscoveryError({
      endpoint: "(invalid)",
      operation,
      reason: "not a host:port endpoint",
    });
  }
  const reply = yield* httpGet(endpoint, path, operation);
  const parsed = yield* decodeJsonText(reply.body.toString("utf8")).pipe(
    Effect.tapError((cause) =>
      Effect.logDebug("obu.discovery.invalid_json", {
        endpoint: endpoint.display,
        operation,
        cause,
      }),
    ),
    Effect.mapError(
      () =>
        new DiscoveryError({
          endpoint: endpoint.display,
          operation,
          reason: "the reply is not JSON",
        }),
    ),
  );
  return { endpoint, parsed };
});

/** `/json/version` of a debug endpoint at `base` (`host:port` plus any endpoint path). */
export const version = Effect.fn("discovery.version")(function* (base: string) {
  const { endpoint, parsed } = yield* getJson(base, "/json/version", "version");
  if (!isJsonObject(parsed) || typeof parsed.Browser !== "string") {
    return yield* new DiscoveryError({
      endpoint: endpoint.display,
      operation: "version",
      reason: "the reply has no Browser field",
    });
  }
  const info: VersionInfo = {
    browser: parsed.Browser,
    protocolVersion:
      typeof parsed["Protocol-Version"] === "string" ? parsed["Protocol-Version"] : "",
  };
  const userAgent = parsed["User-Agent"];
  const webSocketDebuggerUrl = parsed.webSocketDebuggerUrl;
  return {
    ...info,
    ...(typeof userAgent === "string" ? { userAgent } : {}),
    ...(typeof webSocketDebuggerUrl === "string" ? { webSocketDebuggerUrl } : {}),
  } satisfies VersionInfo;
});

const toTarget = (value: unknown): TargetInfo | undefined => {
  if (!isJsonObject(value) || typeof value.id !== "string" || typeof value.type !== "string")
    return undefined;
  const webSocketDebuggerUrl = value.webSocketDebuggerUrl;
  return {
    id: value.id,
    type: value.type,
    url: typeof value.url === "string" ? value.url : "",
    title: typeof value.title === "string" ? value.title : "",
    attached: value.attached === true,
    ...(typeof webSocketDebuggerUrl === "string" ? { webSocketDebuggerUrl } : {}),
  };
};

/** Every target listed at `/json`. */
export const listTargets = Effect.fn("discovery.listTargets")(function* (base: string) {
  const { endpoint, parsed } = yield* getJson(base, "/json", "list targets");
  const targets = Array.isArray(parsed) ? parsed.map(toTarget) : undefined;
  if (targets === undefined || targets.some((target) => target === undefined)) {
    return yield* new DiscoveryError({
      endpoint: endpoint.display,
      operation: "list targets",
      reason: "the reply is not a target list",
    });
  }
  return targets.filter((target): target is TargetInfo => target !== undefined);
});

export const listPageTargets = (base: string) =>
  Effect.map(listTargets(base), (targets) => targets.filter((target) => target.type === "page"));

const TARGET_CLOSE_SETTLE_INTERVAL_MS = 25;
const TARGET_CLOSE_SETTLE_TIMEOUT_MS = 2_000;

/**
 * Chromium answers `Target.closeTarget` before removing the target from `/json/list`, so wait
 * briefly for the closed tab to disappear before a subsequent `TabsList` observes it.
 */
export const waitForTargetClosed = Effect.fn("discovery.waitForTargetClosed")(function* (
  base: string,
  targetId: string,
) {
  yield* Effect.gen(function* () {
    while (true) {
      const gone = yield* listPageTargets(base).pipe(
        Effect.map((targets) => !targets.some((target) => target.id === targetId)),
        Effect.orElseSucceed(() => true),
      );
      if (gone) return;
      yield* Effect.sleep(Duration.millis(TARGET_CLOSE_SETTLE_INTERVAL_MS));
    }
  }).pipe(Effect.timeoutOption(Duration.millis(TARGET_CLOSE_SETTLE_TIMEOUT_MS)), Effect.asVoid);
});

/** Real web pages first, then blank and new-tab pages, then other pages, then extension and DevTools pages. */
export const pagePriority = (url: string): number => {
  if (url.startsWith("https://") || url.startsWith("http://")) return 0;
  if (
    url === "" ||
    url === "about:blank" ||
    url.startsWith("chrome://newtab") ||
    url.startsWith("edge://newtab") ||
    url.startsWith("brave://newtab")
  ) {
    return 1;
  }
  if (url.startsWith("devtools://") || url.startsWith("chrome-extension://")) return 3;
  return 2;
};

/** The best page target with a WebSocket URL; the first listed wins a tie. */
export const pickPageTarget = (targets: ReadonlyArray<TargetInfo>): TargetInfo | undefined => {
  let best: TargetInfo | undefined;
  for (const target of targets) {
    if (target.type !== "page" || target.webSocketDebuggerUrl === undefined) continue;
    if (best === undefined || pagePriority(target.url) < pagePriority(best.url)) best = target;
  }
  return best;
};

export const firstPageTarget = Effect.fn("discovery.firstPageTarget")(function* (base: string) {
  const best = pickPageTarget(yield* listTargets(base));
  if (best === undefined) return yield* new NoPageTarget();
  return best;
});

const LISTENING_WAIT_MS = 400;
const LISTENING_READ_CAP = 8192;

/**
 * Whether a DevTools endpoint answers on `127.0.0.1:port`. HTTP/1.1: Brave ignores HTTP/1.0.
 * Each step gets 400 ms.
 */
export const devtoolsListening = (port: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const chunks: Array<Buffer> = [];
    let received = 0;
    let settled = false;
    const socket = NodeNet.connect({ host: "127.0.0.1", port });
    const finish = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const reply = NodeBuffer.Buffer.concat(chunks).toString("utf8");
      resume(Effect.succeed(reply.startsWith("HTTP/1.1 200") && reply.includes('"Browser"')));
    };
    socket.setTimeout(LISTENING_WAIT_MS, finish);
    socket.on("connect", () => {
      socket.write(
        `GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (
        received >= LISTENING_READ_CAP ||
        tryParseCompleteReply(NodeBuffer.Buffer.concat(chunks)) !== undefined
      ) {
        finish();
      }
    });
    socket.on("error", finish);
    socket.on("end", finish);
    socket.on("close", finish);
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  });
