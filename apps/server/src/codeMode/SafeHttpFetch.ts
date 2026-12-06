// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- the connect-time lookup is a Node callback API.
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import { oniError, type OniError } from "@onicode/contracts";
import { isLocalLoopbackHost, normalizeHostname } from "@onicode/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import {
  isAllowedAddress,
  isGloballyRoutable,
  isPrivateOrTailnetAddress,
} from "../mcp/McpWebhookTransport.ts";
import { PublicAccess } from "../publicAccess/PublicAccess.ts";
import { ServerConfig } from "../config.ts";

const FETCH_TIMEOUT_MS = 120_000;
const FETCH_MAX_REDIRECTS = 5;
const FETCH_USER_AGENT = "Onicode-code-mode";
export const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";
const RESOLVE_TIMEOUT_MS = 5_000;

export type SafeHttpHeaders = ReadonlyArray<readonly [string, string]>;

export interface SafeFetchInput {
  readonly url: string;
  readonly method: string;
  readonly headers: SafeHttpHeaders;
  readonly body?: Uint8Array | undefined;
  /** The most body bytes held in memory; a larger body goes to `overflow`'s file, or fails. */
  readonly maxBytes: number;
  /** Where a body over `maxBytes` is streamed, up to `maxBytes` of its own; then `spilled` is set. */
  readonly overflow?:
    | {
        readonly maxBytes: number;
        readonly file: Effect.Effect<string, OniError>;
      }
    | undefined;
  /** Whether a redirect may go to this URL; a hop it refuses returns the 3xx unfollowed. */
  readonly admits?: ((url: URL) => boolean) | undefined;
}

export interface SafeFetchResponse {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly redirected: boolean;
  readonly headers: SafeHttpHeaders;
  /** Empty when the body went to a file. */
  readonly body: Uint8Array;
  readonly spilled?: { readonly path: string; readonly bytes: number };
}

/**
 * Which addresses a connection may reach. Chosen per request from its URL (and the profile), and
 * enforced twice: by the pre-check, for an early error, and by the agent's `lookup` at connect time,
 * which is what closes DNS rebinding.
 */
export type AddressPolicy =
  /** `https:` to a name or a non-loopback literal: global unicast, private, tailnet. */
  | "allowed"
  /** `http:` to a name or a non-loopback literal: private or tailnet only. */
  | "plaintext"
  /** A loopback-literal URL host (`localhost`, `127.x`, `[::1]`). */
  | "loopback"
  /** The npm profile: globally routable only. */
  | "global";

export type SafeFetchProfile = "code" | "mcp" | "npm";

/** Resolves a host name to every address it has; `[]` when it does not resolve. */
export type ResolveHost = (host: string) => Promise<ReadonlyArray<string>>;

/** One request on one connection: no redirect handling, no caps. The production one is `node:http`. */
export type SafeHttpTransport = (request: {
  readonly url: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | undefined;
  readonly policy: AddressPolicy;
  readonly lookup: NodeNet.LookupFunction;
  readonly signal: AbortSignal;
}) => Promise<TransportResponse>;

export interface TransportResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: SafeHttpHeaders;
  readonly body: NodeStream.Readable;
}

const BLOCKED_ADDRESS_CODE = "ONICODE_FETCH_BLOCKED_ADDRESS";
const OWN_SERVER_CODE = "ONICODE_FETCH_OWN_SERVER";

class SafeHttpRefused extends Schema.TaggedError<SafeHttpRefused>()("SafeHttpRefused", {
  message: Schema.String,
}) {}

const isLoopbackAddress = (address: string): boolean => {
  const family = NodeNet.isIP(address);
  if (family === 4) return address.startsWith("127.");
  return family === 6 && normalizeHostname(address) === "::1";
};

/** `localhost`, `127.x` or `[::1]`: the only hosts that may reach loopback. */
export const isLoopbackLiteralHost = isLocalLoopbackHost;

const addressAllowedBy = (policy: AddressPolicy, address: string): boolean => {
  switch (policy) {
    case "allowed":
      return isAllowedAddress(address);
    case "plaintext":
      return isPrivateOrTailnetAddress(address);
    case "loopback":
      return isLoopbackAddress(address);
    case "global":
      return isGloballyRoutable(address);
  }
};

const defaultPort = (url: URL) =>
  url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;

const resolveAll: ResolveHost = (host) =>
  new Promise((resolve) => {
    NodeDns.lookup(host, { all: true, verbatim: true }, (error, addresses) =>
      resolve(error === null ? addresses.map((entry) => entry.address) : []),
    );
  });

const fetchError = (
  code: "permission_denied" | "invalid_arguments" | "upstream_error" | "result_too_large",
  message: string,
  extra?: Parameters<typeof oniError>[2],
) => oniError(code, message, { tool: "oni.fetch", ...extra });

const blocked = (host: string) =>
  fetchError("permission_denied", `${host} is not an address scripts may reach.`, {
    reason: "fetch_blocked_address",
    data: { host },
  });

const ownServer = () =>
  fetchError("permission_denied", "Scripts cannot call the Onicode server.", {
    reason: "fetch_own_server",
  });

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "proxy-connection",
]);
const CROSS_ORIGIN_DROPPED = new Set(["authorization", "cookie", "proxy-authorization"]);

const headerRecord = (
  headers: SafeHttpHeaders,
  drop: (name: string) => boolean,
): Record<string, string> => {
  const record: Record<string, string> = {};
  for (const [rawName, value] of headers) {
    const name = rawName.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(name) || drop(name)) continue;
    record[name] = record[name] === undefined ? value : `${record[name]}, ${value}`;
  }
  return record;
};

const pairsFromRaw = (raw: ReadonlyArray<string>): SafeHttpHeaders => {
  const pairs: Array<readonly [string, string]> = [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    pairs.push([raw[index]!.toLowerCase(), raw[index + 1]!]);
  }
  return pairs;
};

const headerValue = (headers: SafeHttpHeaders, name: string) =>
  headers.find(([key]) => key === name)?.[1];

const isRedirect = (status: number) =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

/** The production transport: `node:http`, one agent per address policy, no env proxy. */
export const makeNodeTransport = (): {
  readonly transport: SafeHttpTransport;
  readonly close: () => void;
} => {
  // One agent per lookup (an address policy and a port) and scheme: an agent's own lookup
  // overrides a request's, so the lookup that checks the port must be the agent's.
  const agents = new Map<NodeNet.LookupFunction, Map<boolean, NodeHttp.Agent>>();
  const agentFor = (https: boolean, lookup: NodeNet.LookupFunction) => {
    const byScheme = agents.get(lookup) ?? new Map<boolean, NodeHttp.Agent>();
    agents.set(lookup, byScheme);
    const existing = byScheme.get(https);
    if (existing !== undefined) return existing;
    const options = { keepAlive: true, lookup };
    const agent = https ? new NodeHttps.Agent(options) : new NodeHttp.Agent(options);
    byScheme.set(https, agent);
    return agent;
  };
  const transport: SafeHttpTransport = (request) =>
    new Promise((resolve, reject) => {
      const https = request.url.protocol === "https:";
      const send = https ? NodeHttps.request : NodeHttp.request;
      const nodeRequest = send(request.url, {
        agent: agentFor(https, request.lookup),
        method: request.method,
        headers: request.headers,
        signal: request.signal,
      });
      nodeRequest.once("error", reject);
      nodeRequest.once("response", (response) =>
        resolve({
          status: response.statusCode ?? 0,
          statusText: response.statusMessage ?? "",
          headers: pairsFromRaw(response.rawHeaders),
          body: response,
        }),
      );
      nodeRequest.end(request.body === undefined ? undefined : Buffer.from(request.body));
    });
  return {
    transport,
    close: () => {
      for (const byScheme of agents.values())
        for (const agent of byScheme.values()) agent.destroy();
      agents.clear();
    },
  };
};

const decompressor = (headers: SafeHttpHeaders) => {
  switch (headerValue(headers, "content-encoding")?.trim().toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return NodeZlib.createGunzip();
    case "deflate":
      return NodeZlib.createInflate();
    case "br":
      return NodeZlib.createBrotliDecompress();
    default:
      return undefined;
  }
};

/**
 * The body as its content encoding decodes it. `pipeline`, not `pipe`: a reset or truncated
 * source fails the decoder instead of leaving it waiting, and destroying either end destroys both.
 */
const decoded = (body: NodeStream.Readable, headers: SafeHttpHeaders): NodeStream.Readable => {
  const decoder = decompressor(headers);
  if (decoder === undefined) return body;
  return NodeStream.pipeline(body, decoder, () => {});
};

const bodyFailed = (cause: unknown) =>
  fetchError("upstream_error", `Reading the response failed: ${String(cause)}`, {
    data: { cause: "body" },
  });

const OVER_CAP = "ONICODE_FETCH_OVER_CAP";
const overCap = () => Object.assign(new Error("over the cap"), { code: OVER_CAP });

const asBuffer = (chunk: unknown) =>
  Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);

/**
 * Reads up to `limit` bytes into memory. Past it, the chunks read so far come back and `chunks`
 * stays open, so the rest can go to a file. Aborting destroys the stream.
 */
const readUpTo = (body: NodeStream.Readable, chunks: AsyncIterator<unknown>, limit: number) =>
  Effect.tryPromise({
    try: async (signal) => {
      const abort = () => body.destroy();
      signal.addEventListener("abort", abort, { once: true });
      try {
        const head: Array<Buffer> = [];
        let total = 0;
        for (;;) {
          const next = await chunks.next();
          if (next.done === true) {
            return { done: true as const, bytes: new Uint8Array(Buffer.concat(head, total)) };
          }
          const buffer = asBuffer(next.value);
          total += buffer.byteLength;
          head.push(buffer);
          if (total > limit) return { done: false as const, head };
        }
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
    catch: bodyFailed,
  });

/** Writes `head` then the rest of `chunks` to `file`; `undefined`, and no file, past `limit`. */
const streamToFile = (
  chunks: AsyncIterator<unknown>,
  head: ReadonlyArray<Buffer>,
  file: string,
  limit: number,
) =>
  Effect.tryPromise({
    try: async (signal) => {
      let total = 0;
      async function* capped() {
        for (const chunk of head) {
          total += chunk.byteLength;
          if (total > limit) throw overCap();
          yield chunk;
        }
        for (;;) {
          const next = await chunks.next();
          if (next.done === true) return;
          const buffer = asBuffer(next.value);
          total += buffer.byteLength;
          if (total > limit) throw overCap();
          yield buffer;
        }
      }
      try {
        await NodeStreamPromises.pipeline(
          capped(),
          NodeFS.createWriteStream(file, { mode: 0o600 }),
          { signal },
        );
        return total;
      } catch (cause) {
        await NodeFSP.rm(file, { force: true });
        if ((cause as { code?: unknown } | null)?.code === OVER_CAP) return undefined;
        throw cause;
      }
    },
    catch: bodyFailed,
  });

interface Hop {
  readonly url: URL;
  readonly policy: AddressPolicy;
  /** Every address the pre-check saw is globally routable. */
  readonly global: boolean;
}

export const make = (options: {
  readonly resolve?: ResolveHost | undefined;
  readonly transport: SafeHttpTransport;
  /** The Onicode server's own listening ports; a script never reaches them. */
  readonly ownPorts: () => ReadonlyArray<number>;
  /** This machine's own interface addresses (beside loopback), on which the own ports are refused too. */
  readonly ownAddresses?: () => ReadonlyArray<string>;
  /** The ports Tailscale Serve publishes the server on, at this machine's tailnet address. */
  readonly servePorts?: () => ReadonlyArray<number>;
}) => {
  const resolve = options.resolve ?? resolveAll;
  const ownAddresses =
    options.ownAddresses ??
    (() =>
      Object.values(NodeOS.networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .map((entry) => normalizeHostname(entry.address)));

  // A slow resolver counts as no answer.
  const resolveBounded = (host: string): Promise<ReadonlyArray<string>> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      resolve(host).catch((): ReadonlyArray<string> => []),
      new Promise<ReadonlyArray<string>>((done) => {
        timer = setTimeout(() => done([]), RESOLVE_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  };

  const isOwnServer = (host: string, port: number) =>
    (options.ownPorts().includes(port) &&
      (isLoopbackLiteralHost(host) || ownAddresses().includes(host))) ||
    ((options.servePorts?.() ?? []).includes(port) && ownAddresses().includes(host));

  const lookupFor =
    (policy: AddressPolicy, port: number): NodeNet.LookupFunction =>
    (hostname, lookupOptions, callback) => {
      const host = normalizeHostname(hostname);
      // Only `localhost` reaches loopback by name; any other name is resolved and checked.
      if (policy === "loopback" && host !== "localhost") {
        callback(
          Object.assign(new Error(`${hostname} is not a loopback literal`), {
            code: BLOCKED_ADDRESS_CODE,
          }),
          "",
        );
        return;
      }
      void resolveBounded(host).then((addresses) => {
        if (addresses.length === 0) {
          return callback(
            Object.assign(new Error(`${hostname} could not be resolved`), {
              code: "ENOTFOUND",
            }),
            "",
          );
        }
        if (!addresses.every((address) => addressAllowedBy(policy, address))) {
          return callback(
            Object.assign(new Error(`${hostname} is not an allowed address`), {
              code: BLOCKED_ADDRESS_CODE,
            }),
            "",
          );
        }
        // The pre-check saw other addresses; a name that rebinds to this host must not reach the server.
        if (addresses.some((address) => isOwnServer(normalizeHostname(address), port))) {
          return callback(
            Object.assign(new Error(`${hostname} is the Onicode server`), {
              code: OWN_SERVER_CODE,
            }),
            "",
          );
        }
        const entries = addresses.map((address) => ({
          address,
          family: NodeNet.isIP(address),
        }));
        if (lookupOptions.all === true) return callback(null, entries);
        const preferred =
          entries.find(
            (entry) => lookupOptions.family === undefined || entry.family === lookupOptions.family,
          ) ?? entries[0]!;
        return callback(null, preferred.address, preferred.family);
      });
    };
  const lookups = new Map<string, NodeNet.LookupFunction>();
  const lookupOf = (policy: AddressPolicy, port: number) => {
    const key = `${policy}:${port}`;
    const known = lookups.get(key);
    if (known !== undefined) return known;
    const made = lookupFor(policy, port);
    lookups.set(key, made);
    return made;
  };

  /** The pre-check: scheme, credentials, literal addresses, own server; resolves names for an early error. */
  const check = Effect.fn("SafeHttpFetch.check")(function* (url: URL, profile: SafeFetchProfile) {
    const host = normalizeHostname(url.hostname);
    if (url.username !== "" || url.password !== "") {
      return yield* fetchError("permission_denied", "URLs with credentials are refused.", {
        reason: "fetch_scheme",
        data: { url: url.origin },
      });
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return yield* fetchError("permission_denied", `${url.protocol} URLs are refused.`, {
        reason: "fetch_scheme",
      });
    }
    if (profile === "npm") {
      if (url.protocol !== "https:") {
        return yield* fetchError("permission_denied", "npm downloads use https only.", {
          reason: "fetch_scheme",
        });
      }
      const addresses =
        NodeNet.isIP(host) !== 0 ? [host] : yield* Effect.promise(() => resolveBounded(host));
      if (addresses.length === 0 || !addresses.every(isGloballyRoutable)) {
        return yield* blocked(host);
      }
      return { url, policy: "global", global: true } satisfies Hop;
    }
    if (isLoopbackLiteralHost(host)) {
      if (isOwnServer(host, defaultPort(url))) return yield* ownServer();
      return { url, policy: "loopback", global: false } satisfies Hop;
    }
    const addresses =
      NodeNet.isIP(host) !== 0 ? [host] : yield* Effect.promise(() => resolveBounded(host));
    if (addresses.length === 0) {
      return yield* fetchError("upstream_error", `${host} could not be resolved.`, {
        data: { host, cause: "dns" },
      });
    }
    if (addresses.some((address) => isOwnServer(normalizeHostname(address), defaultPort(url)))) {
      return yield* ownServer();
    }
    if (url.protocol === "http:") {
      if (!addresses.every(isAllowedAddress)) return yield* blocked(host);
      if (!addresses.every(isPrivateOrTailnetAddress)) {
        return yield* fetchError(
          "permission_denied",
          "Plain http reaches only loopback, private and tailnet addresses; use https.",
          { reason: "fetch_scheme", data: { host } },
        );
      }
      return { url, policy: "plaintext", global: false } satisfies Hop;
    }
    if (!addresses.every(isAllowedAddress)) return yield* blocked(host);
    return { url, policy: "allowed", global: addresses.every(isGloballyRoutable) } satisfies Hop;
  });

  const transportError = (url: URL, cause: unknown): OniError => {
    const code = (cause as { code?: unknown } | null)?.code;
    if (code === BLOCKED_ADDRESS_CODE) return blocked(normalizeHostname(url.hostname));
    if (code === OWN_SERVER_CODE) return ownServer();
    return fetchError("upstream_error", `Request to ${url.origin} failed: ${String(cause)}`, {
      data: { url: url.origin, cause: typeof code === "string" ? code : "network" },
    });
  };

  const send = (
    hop: Hop,
    request: {
      readonly method: string;
      readonly headers: Record<string, string>;
      readonly body: Uint8Array | undefined;
    },
  ) =>
    Effect.tryPromise({
      try: (signal) =>
        options.transport({
          url: hop.url,
          method: request.method,
          headers: request.headers,
          body: request.body,
          policy: hop.policy,
          lookup: lookupOf(hop.policy, defaultPort(hop.url)),
          signal,
        }),
      catch: (cause) => transportError(hop.url, cause),
    });

  /** Sends one request through its redirects. Returns the last response with its body still unread. */
  const exchange = Effect.fn("SafeHttpFetch.exchange")(function* (
    input: {
      readonly url: string;
      readonly method: string;
      readonly headers: SafeHttpHeaders;
      readonly body?: Uint8Array | undefined;
      readonly admits?: ((url: URL) => boolean) | undefined;
    },
    profile: SafeFetchProfile,
  ) {
    if (!URL.canParse(input.url)) {
      return yield* fetchError("invalid_arguments", `Not a URL: ${input.url}`, {
        reason: "decode_failed",
      });
    }
    let hop: Hop = yield* check(new URL(input.url), profile);
    let method = input.method.toUpperCase();
    let body = input.body;
    let crossOrigin = false;
    let redirected = false;
    const userAgentSet = input.headers.some(([name]) => name.toLowerCase() === "user-agent");
    const encodingSet = input.headers.some(([name]) => name.toLowerCase() === "accept-encoding");
    for (let hops = 0; ; hops++) {
      const headers = headerRecord(input.headers, (name) =>
        crossOrigin ? CROSS_ORIGIN_DROPPED.has(name) : false,
      );
      if (!userAgentSet) headers["user-agent"] = FETCH_USER_AGENT;
      if (!encodingSet && profile !== "mcp") headers["accept-encoding"] = "gzip, deflate, br";
      const response = yield* send(hop, { method, headers, body });
      const location = headerValue(response.headers, "location");
      const follows =
        isRedirect(response.status) &&
        location !== undefined &&
        profile !== "mcp" &&
        (method === "GET" || method === "HEAD" || (profile === "npm" && method === "GET"));
      if (!follows) return { response, url: hop.url, redirected };
      const next = URL.canParse(location, hop.url) ? new URL(location, hop.url) : undefined;
      // A loopback-literal request never leaves loopback through a redirect (canon 50 R4), a
      // remote one never enters it, and no hop reaches an origin the caller did not admit: each
      // would be a destination nobody approved, so the 3xx is returned.
      if (
        next === undefined ||
        (hop.policy === "loopback" && !isLoopbackLiteralHost(next.hostname)) ||
        (profile === "code" && hop.policy !== "loopback" && isLoopbackLiteralHost(next.hostname)) ||
        (input.admits !== undefined && !input.admits(next))
      ) {
        return { response, url: hop.url, redirected };
      }
      if (hops + 1 > FETCH_MAX_REDIRECTS) {
        response.body.destroy();
        return yield* fetchError("upstream_error", `More than ${FETCH_MAX_REDIRECTS} redirects.`, {
          data: { url: hop.url.origin, cause: "redirects" },
        });
      }
      const checked = yield* check(next, profile).pipe(
        Effect.tapError(() => Effect.sync(() => response.body.destroy())),
      );
      // A public answer never sends a script inside this network: a hop from a globally routable
      // address must stay global, here and at connect time.
      if (profile === "code" && hop.global && !checked.global) {
        return { response, url: hop.url, redirected };
      }
      response.body.destroy();
      const nextHop: Hop = hop.global ? { ...checked, policy: "global" } : checked;
      if (nextHop.url.origin !== hop.url.origin) crossOrigin = true;
      if (response.status === 303 && method !== "HEAD") {
        method = "GET";
        body = undefined;
      }
      hop = nextHop;
      redirected = true;
    }
  });

  const fetch = Effect.fn("SafeHttpFetch.fetch")(
    function* (input: SafeFetchInput) {
      return yield* Effect.acquireUseRelease(
        exchange(input, "code"),
        ({ response, url, redirected }) =>
          Effect.gen(function* () {
            const answer = {
              status: response.status,
              statusText: response.statusText,
              url: url.href,
              redirected,
              headers: response.headers,
            };
            const bodyless =
              input.method.toUpperCase() === "HEAD" ||
              response.status === 204 ||
              response.status === 304;
            if (bodyless) return { ...answer, body: new Uint8Array() } satisfies SafeFetchResponse;
            const body = decoded(response.body, response.headers);
            const chunks = body[Symbol.asyncIterator]();
            const read = yield* readUpTo(body, chunks, input.maxBytes).pipe(
              Effect.onError(() => Effect.sync(() => body.destroy())),
            );
            if (read.done) return { ...answer, body: read.bytes } satisfies SafeFetchResponse;
            const tooLarge = (limit: number) =>
              fetchError("result_too_large", `The response body is larger than ${limit} bytes.`, {
                data: { bytes: limit },
              });
            if (input.overflow === undefined) {
              body.destroy();
              return yield* tooLarge(input.maxBytes);
            }
            const file = yield* input.overflow.file;
            const bytes = yield* streamToFile(
              chunks,
              read.head,
              file,
              input.overflow.maxBytes,
            ).pipe(Effect.onExit(() => Effect.sync(() => body.destroy())));
            if (bytes === undefined) return yield* tooLarge(input.overflow.maxBytes);
            return {
              ...answer,
              body: new Uint8Array(),
              spilled: { path: file, bytes },
            } satisfies SafeFetchResponse;
          }),
        // A body left unread (an error, a timeout, a Stop) must not hold its socket open.
        ({ response }) => Effect.sync(() => response.body.destroy()),
      );
    },
    (effect) =>
      Effect.timeoutOrElse(effect, {
        duration: FETCH_TIMEOUT_MS,
        orElse: () =>
          Effect.fail(
            fetchError(
              "upstream_error",
              `The request took longer than ${FETCH_TIMEOUT_MS / 1000} s.`,
              {
                data: { cause: "timeout" },
              },
            ),
          ),
      }),
  );

  const requestBody = Effect.fn("SafeHttpFetch.requestBody")(function* (
    request: HttpClientRequest.HttpClientRequest,
  ) {
    const body = request.body;
    switch (body._tag) {
      case "Empty":
        return undefined;
      case "Uint8Array":
        return body.body;
      case "Raw":
        if (typeof body.body === "string") return new TextEncoder().encode(body.body);
        if (body.body instanceof Uint8Array) return body.body;
        return yield* new SafeHttpRefused({ message: "This request body is not supported." });
      case "Stream": {
        // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- HttpBody.Stream carries an unknown error.
        const chunks = yield* Stream.runCollect(body.stream).pipe(
          Effect.mapError(
            (cause) =>
              new SafeHttpRefused({ message: `Reading the request body failed: ${String(cause)}` }),
          ),
        );
        return new Uint8Array(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
      }
      case "FormData":
        return yield* new SafeHttpRefused({ message: "Form bodies are not supported." });
    }
  });

  const webResponse = (response: TransportResponse, method: string) =>
    Effect.try({
      try: () => {
        const bodyless = method === "HEAD" || response.status === 204 || response.status === 304;
        if (bodyless) response.body.destroy();
        const headers = new Headers();
        for (const [name, value] of response.headers) {
          if (name === "content-encoding" || name === "content-length") continue;
          headers.append(name, value);
        }
        return new Response(
          bodyless
            ? null
            : (NodeStream.Readable.toWeb(
                decoded(response.body, response.headers),
              ) as ReadableStream<Uint8Array>),
          { status: response.status, statusText: response.statusText, headers },
        );
      },
      catch: (cause) => {
        response.body.destroy();
        return new SafeHttpRefused({ message: `Unusable response: ${String(cause)}` });
      },
    });

  /**
   * An Effect `HttpClient` with a profile's address rules: `mcp` refuses redirects, so a
   * sign-in token never follows one, and sends the headers it is given, the owner's configured ones included, as a
   * direct connection would (Onicode's own token is the pool's to withhold); `npm` reaches only
   * globally routable `https:` hosts, redirects included.
   */
  const httpClient = (profile: "mcp" | "npm"): HttpClient.HttpClient =>
    HttpClient.make((request, url) =>
      Effect.gen(function* () {
        if (profile === "npm" && !url.href.startsWith(`${NPM_REGISTRY_ORIGIN}/`)) {
          return yield* new SafeHttpRefused({
            message: `npm requests start at ${NPM_REGISTRY_ORIGIN}.`,
          });
        }
        const body = yield* requestBody(request);
        const { response } = yield* exchange(
          { url: url.href, method: request.method, headers: Object.entries(request.headers), body },
          profile,
        );
        return HttpClientResponse.fromWeb(request, yield* webResponse(response, request.method));
      }).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause,
                description: cause.message,
              }),
            }),
        ),
      ),
    );

  return SafeHttpFetch.of({ fetch, httpClient });
};

export class SafeHttpFetch extends Context.Service<
  SafeHttpFetch,
  {
    readonly fetch: (input: SafeFetchInput) => Effect.Effect<SafeFetchResponse, OniError>;
    readonly httpClient: (profile: "mcp" | "npm") => HttpClient.HttpClient;
  }
>()("onicode/codeMode/SafeHttpFetch") {}

export const layer = Layer.effect(
  SafeHttpFetch,
  Effect.gen(function* () {
    // Built below the HTTP server in production, so the configured port is the one it listens on.
    const config = yield* Effect.serviceOption(ServerConfig);
    const server = yield* Effect.serviceOption(HttpServer.HttpServer);
    const ownPorts = [
      ...Option.match(config, {
        onNone: () => [],
        onSome: ({ port }) => (port > 0 ? [port] : []),
      }),
      ...Option.match(server, {
        onNone: () => [],
        onSome: (httpServer) =>
          NetAddress.isInetAddress(httpServer.address) ? [httpServer.address.port] : [],
      }),
    ];
    const publicAccess = yield* PublicAccess;
    const node = yield* Effect.acquireRelease(Effect.sync(makeNodeTransport), (value) =>
      Effect.sync(value.close),
    );
    // Serve fronts the server on the tailnet address; Funnel's origin is refused by the fetch run.
    const servePorts = Option.match(config, {
      onNone: () => [],
      onSome: ({ tailscaleServeEnabled, tailscaleServePort }) =>
        tailscaleServeEnabled ? [tailscaleServePort] : [],
    });
    return make({
      transport: node.transport,
      ownPorts: () => {
        const listener = publicAccess.listenerPort();
        return listener === null ? ownPorts : [...ownPorts, listener];
      },
      servePorts: () => servePorts,
    });
  }),
);
