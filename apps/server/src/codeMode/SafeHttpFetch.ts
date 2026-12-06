// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- the connect-time lookup is a Node callback API.
import * as NodeDns from "node:dns";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeStream from "node:stream";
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
import { ServerConfig } from "../config.ts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";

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
  /** Bodies larger than this come back with `overflow: true` (up to `overflowBytes`) or fail. */
  readonly maxBytes: number;
  /** When set, a body over `maxBytes` but within this is still read and returned with `overflow: true`. */
  readonly overflowBytes?: number | undefined;
  /** Whether a redirect may go to this URL; a hop it refuses returns the 3xx unfollowed. */
  readonly admits?: ((url: URL) => boolean) | undefined;
}

export interface SafeFetchResponse {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly redirected: boolean;
  readonly headers: SafeHttpHeaders;
  readonly body: Uint8Array;
  readonly overflow?: true;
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
  const agents = new Map<string, NodeHttp.Agent>();
  const agentFor = (policy: AddressPolicy, https: boolean, lookup: NodeNet.LookupFunction) => {
    const key = `${policy}:${https ? "https" : "http"}`;
    const existing = agents.get(key);
    if (existing !== undefined) return existing;
    const options = { keepAlive: true, lookup };
    const agent = https ? new NodeHttps.Agent(options) : new NodeHttp.Agent(options);
    agents.set(key, agent);
    return agent;
  };
  const transport: SafeHttpTransport = (request) =>
    new Promise((resolve, reject) => {
      const https = request.url.protocol === "https:";
      const send = https ? NodeHttps.request : NodeHttp.request;
      const nodeRequest = send(request.url, {
        agent: agentFor(request.policy, https, request.lookup),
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
      for (const agent of agents.values()) agent.destroy();
      agents.clear();
    },
  };
};

const decoded = (body: NodeStream.Readable, headers: SafeHttpHeaders): NodeStream.Readable => {
  const encoding = headerValue(headers, "content-encoding")?.trim().toLowerCase();
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return body.pipe(NodeZlib.createGunzip());
    case "deflate":
      return body.pipe(NodeZlib.createInflate());
    case "br":
      return body.pipe(NodeZlib.createBrotliDecompress());
    default:
      return body;
  }
};

/** Reads a body with a cap; `undefined` once it passes `limit`, after destroying the stream. */
const readCapped = (body: NodeStream.Readable, limit: number) =>
  Effect.tryPromise({
    try: async () => {
      const chunks: Array<Buffer> = [];
      let total = 0;
      for await (const chunk of body) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += buffer.byteLength;
        if (total > limit) {
          body.destroy();
          return undefined;
        }
        chunks.push(buffer);
      }
      return new Uint8Array(Buffer.concat(chunks, total));
    },
    catch: (cause) =>
      fetchError("upstream_error", `Reading the response failed: ${String(cause)}`, {
        data: { cause: "body" },
      }),
  });

interface Hop {
  readonly url: URL;
  readonly policy: AddressPolicy;
}

export const make = (options: {
  readonly resolve?: ResolveHost | undefined;
  readonly transport: SafeHttpTransport;
  /** The Onicode server's own listening ports; a script never reaches them. */
  readonly ownPorts: () => ReadonlyArray<number>;
  /** This machine's own interface addresses (beside loopback), on which the own ports are refused too. */
  readonly ownAddresses?: () => ReadonlyArray<string>;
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

  const lookupFor =
    (policy: AddressPolicy): NodeNet.LookupFunction =>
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
  const lookups = new Map<AddressPolicy, NodeNet.LookupFunction>(
    (["allowed", "plaintext", "loopback", "global"] as const).map((policy) => [
      policy,
      lookupFor(policy),
    ]),
  );

  const isOwnServer = (host: string, port: number) =>
    options.ownPorts().includes(port) &&
    (isLoopbackLiteralHost(host) || ownAddresses().includes(host));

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
      return { url, policy: "global" } satisfies Hop;
    }
    if (isLoopbackLiteralHost(host)) {
      if (isOwnServer(host, defaultPort(url))) {
        return yield* fetchError("permission_denied", "Scripts cannot call the Onicode server.", {
          reason: "fetch_own_server",
        });
      }
      return { url, policy: "loopback" } satisfies Hop;
    }
    const addresses =
      NodeNet.isIP(host) !== 0 ? [host] : yield* Effect.promise(() => resolveBounded(host));
    if (addresses.length === 0) {
      return yield* fetchError("upstream_error", `${host} could not be resolved.`, {
        data: { host, cause: "dns" },
      });
    }
    if (addresses.some((address) => isOwnServer(normalizeHostname(address), defaultPort(url)))) {
      return yield* fetchError("permission_denied", "Scripts cannot call the Onicode server.", {
        reason: "fetch_own_server",
      });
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
      return { url, policy: "plaintext" } satisfies Hop;
    }
    if (!addresses.every(isAllowedAddress)) return yield* blocked(host);
    return { url, policy: "allowed" } satisfies Hop;
  });

  const transportError = (url: URL, cause: unknown): OniError => {
    const code = (cause as { code?: unknown } | null)?.code;
    if (code === BLOCKED_ADDRESS_CODE) return blocked(normalizeHostname(url.hostname));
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
          lookup: lookups.get(hop.policy)!,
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
    let hop = yield* check(new URL(input.url), profile);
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
      // A loopback-literal request never leaves loopback through a redirect (canon 50 R4), and no
      // hop reaches an origin the caller did not admit: either would be a destination nobody
      // approved, so the 3xx is returned.
      if (
        next === undefined ||
        (hop.policy === "loopback" && !isLoopbackLiteralHost(next.hostname)) ||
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
      response.body.destroy();
      const nextHop = yield* check(next, profile);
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
      const { response, url, redirected } = yield* exchange(input, "code");
      const limit = Math.max(input.maxBytes, input.overflowBytes ?? 0);
      const bytes =
        input.method.toUpperCase() === "HEAD" || response.status === 204 || response.status === 304
          ? (response.body.destroy(), new Uint8Array())
          : yield* readCapped(decoded(response.body, response.headers), limit);
      if (bytes === undefined) {
        return yield* fetchError(
          "result_too_large",
          `The response body is larger than ${limit} bytes.`,
          { data: { bytes: limit } },
        );
      }
      return {
        status: response.status,
        statusText: response.statusText,
        url: url.href,
        redirected,
        headers: response.headers,
        body: bytes,
        ...(bytes.byteLength > input.maxBytes ? { overflow: true as const } : {}),
      } satisfies SafeFetchResponse;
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
   * An Effect `HttpClient` with a profile's address rules: `mcp` refuses redirects (as the MCP
   * gateway does) and sends a credential only where `parseCredentialDestination` allows; `npm`
   * reaches only globally routable `https:` hosts, redirects included.
   */
  const httpClient = (profile: "mcp" | "npm"): HttpClient.HttpClient =>
    HttpClient.make((request, url) =>
      Effect.gen(function* () {
        if (profile === "npm" && !url.href.startsWith(`${NPM_REGISTRY_ORIGIN}/`)) {
          return yield* new SafeHttpRefused({
            message: `npm requests start at ${NPM_REGISTRY_ORIGIN}.`,
          });
        }
        const credential = Object.keys(request.headers).some(
          (name) => name.toLowerCase() === "authorization",
        );
        if (profile === "mcp" && credential && parseCredentialDestination(url.href) === undefined) {
          return yield* new SafeHttpRefused({
            message: `${url.origin} may not receive a credential.`,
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
    const node = yield* Effect.acquireRelease(Effect.sync(makeNodeTransport), (value) =>
      Effect.sync(value.close),
    );
    return make({ transport: node.transport, ownPorts: () => ownPorts });
  }),
);
