// oxlint-disable effecttsgo/node-builtin-import -- a synchronous digest names each connection's config.
// The environment's connections to users' MCP servers for code-mode scripts. One service, never
// part of a provider session: provider restarts and credential rotation leave its connections, and
// the background execs using them, alone (canon 7).
import * as NodeCrypto from "node:crypto";

import {
  mcpServerVariableRecord,
  type McpHttpTransport,
  type ProviderMcpServer,
  type ResolvedMcpServer,
  type ThreadId,
} from "@onicode/contracts";
import { stripAppImageRuntimeEnv } from "@onicode/shared/appImageRuntimeEnv";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as KeyedLock from "@onicode/shared/KeyedLock";
import { resolveSpawnCommand } from "@onicode/shared/shell";
import * as McpClient from "effect/ai/McpClient";
import * as McpClientError from "effect/ai/McpClientError";
import * as McpProtocol from "effect/ai/McpProtocol";
import type * as McpSchema from "effect/ai/McpSchema";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as McpClientOAuth from "../../mcp/McpClientOAuth.ts";
import * as McpServerIcons from "../../mcp/McpServerIcons.ts";
import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import { HubExecControl } from "../HubExecControl.ts";
import { parseCredentialDestination } from "../../mcp/mcpUpstreamDestination.ts";
import * as UpstreamMcpTypings from "./UpstreamMcpTypings.ts";

export const IDLE_CLOSE = Duration.minutes(10);
const LIST_TTL_MS = 10 * 60_000;
const AUTH_BLOCKED_TTL_MS = 5 * 60_000;
const FAILED_BACKOFF_BASE_MS = 2_000;
const FAILED_BACKOFF_MAX_MS = 5 * 60_000;
const MAX_VERSION_CACHE_ENTRIES = 512;
export const MAX_STDIO_PROCESSES = 16;
const LANE_PERMITS = 12;

type Protocol = McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>;

// `McpClient` does not negotiate, so the pool tries versions in turn and remembers what worked.
const HTTP_PROTOCOLS: ReadonlyArray<Protocol> = [
  McpProtocol.v2026_07_28,
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
];
const STDIO_PROTOCOLS: ReadonlyArray<Protocol> = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2026_07_28,
];

/** HTTP statuses a server that predates the attempted version answers with. */
const VERSION_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 404, 405, 406, 415, 422]);

/** Whether a failed `initialize` means "not this version" rather than "not now". */
const fallsBackToOlderVersion = (error: McpClientError.McpClientError): boolean => {
  const reason = error.reason;
  return (
    reason._tag === "UnsupportedError" ||
    reason._tag === "ProtocolError" ||
    (reason._tag === "HttpError" && VERSION_REFUSAL_STATUSES.has(reason.status))
  );
};

/** A failure after which the connection is not worth reusing; the next call opens a new one. */
const endsConnection = (error: McpClientError.McpClientError) =>
  error.reason._tag === "TransportError" ||
  error.reason._tag === "ClosedError" ||
  (error.reason._tag === "HttpError" && error.reason.status === 404);

type CallOutcome = NonNullable<
  FeatureMetrics.FeatureAttributes<typeof FeatureMetrics.mcpUpstreamCalls.attributes>["outcome"]
>;

const callOutcome = (exit: Exit.Exit<McpSchema.CallToolResult, McpClientError.McpClientError>) => {
  if (Exit.isSuccess(exit)) return exit.value.isError === true ? "tool_error" : "ok";
  const error = Exit.findErrorOption(exit);
  if (error._tag === "None") return undefined;
  const reason = error.value.reason;
  switch (reason._tag) {
    case "HttpError":
      return reason.status === 401 ? "needs_sign_in" : "failed";
    case "TimeoutError":
      return "timeout";
    case "ToolError":
      return "tool_error";
    case "InputRequiredError":
      return "input_required";
    default:
      return "failed";
  }
};

const poolError = (description: string) =>
  new McpClientError.McpClientError({
    reason: new McpClientError.TransportError({ description }),
  });

/**
 * Names one server config as a thread runs it: the transport with its materialized values, and the
 * worktree for a command, since a stdio server starts there. Hashed, so no secret sits in a key.
 */
const serverFingerprint = (server: ResolvedMcpServer, cwd: string): string =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        server.name,
        server.transport,
        server.transport.type === "stdio" ? cwd : null,
      ]),
    )
    .digest("hex");

type UpstreamStatus = "pending" | "connected" | "needs-auth" | "failed";

interface ServerEntry {
  readonly server: ResolvedMcpServer;
  readonly fingerprint: string;
}

/**
 * Reads the thread's hub servers again, for `policyChanged`; the pool reads no settings itself. It
 * fails when it cannot tell, so the thread keeps the set it has.
 */
type CurrentServers = Effect.Effect<ReadonlyArray<ResolvedMcpServer>, Cause.YieldableError>;

interface ThreadEntry {
  readonly cwd: string;
  readonly servers: ReadonlyMap<string, ServerEntry>;
  readonly current: CurrentServers | undefined;
}

export interface PrimeOptions {
  readonly current?: CurrentServers;
  /** The provider session's MCP credential: `sessionEnded` with another one leaves the thread. */
  readonly session?: string;
}

interface Connection {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly server: string;
  readonly fingerprint: string;
  readonly stdio: boolean;
  readonly client: McpClient.McpClient;
  readonly scope: Scope.Closeable;
  inFlight: number;
  lastUsedAt: number;
  /** Closes once its in-flight calls finish; never handed out again. */
  retired: boolean;
  idle: Fiber.Fiber<void> | undefined;
}

interface Listing {
  readonly tools: ReadonlyArray<McpSchema.Tool>;
  readonly resources: boolean;
  readonly fetchedAt: number;
  readonly ttlMs: number;
}

interface ResourceListing {
  readonly resources: ReadonlyArray<McpSchema.Resource>;
  readonly fetchedAt: number;
}

export interface UpstreamCallInput {
  readonly threadId: ThreadId;
  readonly server: string;
  readonly tool: string;
  readonly args: unknown;
  /** An MRTR retry, passed to `McpClient.callTool` as is. */
  readonly inputResponses?: Readonly<Record<string, McpSchema.McpInputResponse>>;
  readonly requestState?: string;
}

export class UpstreamMcpPool extends Context.Service<
  UpstreamMcpPool,
  {
    /**
     * Replaces the thread's hub-routed servers and starts listing them without waiting. Servers
     * left out lose their connections and typings. `current` re-reads the set on `policyChanged`.
     * The thread stays until archived or deleted, or until its session ends and no exec runs.
     */
    readonly prime: (
      threadId: ThreadId,
      servers: ReadonlyArray<ResolvedMcpServer>,
      cwd: string,
      options?: PrimeOptions,
    ) => Effect.Effect<void>;
    /** Joins an in-flight listing; lists when cold, expired or `refresh`; else the cached list. */
    readonly tools: (
      threadId: ThreadId,
      server: string,
      options?: { readonly refresh?: true },
    ) => Effect.Effect<ReadonlyArray<McpSchema.Tool>, McpClientError.McpClientError>;
    /** The hub-routed names of the thread's last prime. */
    readonly serversForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
    /** The digest of the config the thread runs under that name; none before its prime. */
    readonly fingerprint: (threadId: ThreadId, server: string) => Effect.Effect<string | undefined>;
    /**
     * The last listing of each of the thread's servers, stale ones included, synchronously: an op
     * lookup in a long background exec keeps resolving after a list expires.
     */
    readonly listed: (
      threadId: ThreadId,
    ) => ReadonlyMap<string, UpstreamMcpTypings.UpstreamListing>;
    /** Raw: the caller maps errors and drives input requests. */
    readonly call: (
      input: UpstreamCallInput,
    ) => Effect.Effect<McpSchema.CallToolResult, McpClientError.McpClientError>;
    readonly listResources: (
      threadId: ThreadId,
      server: string,
    ) => Effect.Effect<ReadonlyArray<McpSchema.Resource>, McpClientError.McpClientError>;
    readonly readResource: (
      threadId: ThreadId,
      server: string,
      uri: string,
    ) => Effect.Effect<McpSchema.ReadResourceResult, McpClientError.McpClientError>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * The thread's provider session ended, the one holding `session` or any when left out: the
     * thread is forgotten unless a later session primed it or one of its execs still runs.
     */
    readonly sessionEnded: (threadId: ThreadId, session?: string) => Effect.Effect<void>;
    /** One of the thread's execs ended: a thread no session holds goes with its last exec. */
    readonly execEnded: (threadId: ThreadId) => Effect.Effect<void>;
    /** After a sign-in, sign-out or save: reconnects the server and re-lists it where it is used. */
    readonly serverChanged: (name: string) => Effect.Effect<void>;
    /** Settings changed: re-reads each thread's servers and closes connections whose config moved. */
    readonly policyChanged: Effect.Effect<void>;
    /** `policyChanged` for one thread, after its own tool switches changed; false when never primed. */
    readonly threadChanged: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** The hub-routed HTTP server this thread uses under that name, for Onicode's own sign-in. */
    readonly signInTarget: (
      threadId: ThreadId,
      server: string,
    ) => Effect.Effect<ResolvedMcpServer | undefined>;
    /** For the thread's MCP dialog; opens no connection. */
    readonly statusForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ProviderMcpServer>>;
  }
>()("onicode/codeMode/upstream/UpstreamMcpPool") {}

const make = Effect.gen(function* () {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const typings = yield* UpstreamMcpTypings.UpstreamMcpTypings;
  const baseHttp = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner;
  const poolScope = yield* Effect.scope;
  const execs = yield* Effect.serviceOption(HubExecControl);
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);

  const threads = new Map<ThreadId, ThreadEntry>();
  /** Threads a live provider session primed, to that session's credential when it named one. */
  const holders = new Map<ThreadId, string | undefined>();
  /** Orders a thread's primes and forgets: a late forget must not drop a fresh prime's typings. */
  const threadLock = yield* KeyedLock.make<ThreadId>();
  const connections = new Map<string, Connection>();
  /** Connections being opened, each in its own fiber; callers await it and may give up alone. */
  const connecting = new Map<
    string,
    {
      readonly server: string;
      readonly generation: number;
      readonly stdio: boolean;
      readonly connected: Deferred.Deferred<Connection, McpClientError.McpClientError>;
    }
  >();
  const listings = new Map<string, Listing>();
  const authBlocked = new Map<
    string,
    {
      readonly server: string;
      readonly error: McpClientError.McpClientError;
      readonly at: number;
    }
  >();
  const failedBackoff = new Map<
    string,
    {
      readonly server: string;
      readonly error: McpClientError.McpClientError;
      readonly failures: number;
      readonly retryAt: number;
    }
  >();
  const resourceListings = new Map<string, ResourceListing>();
  /** By fingerprint, as `listings`: threads on one config share one listing. */
  const listingInFlight = new Map<
    string,
    {
      readonly fiber: Fiber.Fiber<ReadonlyArray<McpSchema.Tool>, McpClientError.McpClientError>;
      /** The thread whose connection lists it. */
      readonly threadId: ThreadId;
    }
  >();
  /** Bumped by `serverChanged`: a listing begun before it neither publishes nor reports. */
  const generations = new Map<string, number>();
  const generationOf = (fingerprint: string) => generations.get(fingerprint) ?? 0;
  /** Bumped by `serverChanged(name)` even when no thread currently holds `name`. */
  const serverGenerations = new Map<string, number>();
  const serverGenerationOf = (server: string) => serverGenerations.get(server) ?? 0;
  const fingerprintHeld = (fingerprint: string) => {
    for (const thread of threads.values()) {
      for (const entry of thread.servers.values()) {
        if (entry.fingerprint === fingerprint) return true;
      }
    }
    return false;
  };
  const statuses = new Map<string, { readonly status: UpstreamStatus; readonly error?: string }>();
  const lanes = new Map<string, Semaphore.Semaphore>();
  // Bounded LRU surviving thread churn (`pruneFingerprints`); cleared only on `serverChanged`.
  const versions = new Map<string, { readonly server: string; readonly protocol: Protocol }>();
  const getRememberedVersion = (fingerprint: string): Protocol | undefined => {
    const cached = versions.get(fingerprint);
    if (cached === undefined) return undefined;
    versions.delete(fingerprint);
    versions.set(fingerprint, cached);
    return cached.protocol;
  };
  const rememberVersion = (fingerprint: string, server: string, protocol: Protocol) => {
    versions.delete(fingerprint);
    if (versions.size >= MAX_VERSION_CACHE_ENTRIES) {
      const oldest = versions.keys().next().value;
      if (oldest !== undefined) versions.delete(oldest);
    }
    versions.set(fingerprint, { server, protocol });
  };

  const threadServerKey = (threadId: ThreadId, server: string) => `${threadId}\u0000${server}`;
  const connectionKey = (threadId: ThreadId, entry: ServerEntry) =>
    `${threadId}\u0000${entry.server.name}\u0000${entry.fingerprint}`;

  const entryOf = (threadId: ThreadId, server: string) => {
    const entry = threads.get(threadId)?.servers.get(server);
    return entry === undefined
      ? Effect.fail(poolError(`${server} is not one of this thread's MCP servers.`))
      : Effect.succeed(entry);
  };

  const laneOf = (threadId: ThreadId, server: string) =>
    Effect.suspend(() => {
      const key = threadServerKey(threadId, server);
      const known = lanes.get(key);
      if (known !== undefined) return Effect.succeed(known);
      return Semaphore.make(LANE_PERMITS).pipe(
        Effect.map((made) => {
          const raced = lanes.get(key);
          if (raced !== undefined) return raced;
          lanes.set(key, made);
          return made;
        }),
      );
    });

  const setStatus = (threadId: ThreadId, server: string, status: UpstreamStatus, error?: string) =>
    Effect.sync(() => {
      statuses.set(
        threadServerKey(threadId, server),
        error === undefined ? { status } : { status, error },
      );
    });

  const statusOfError = (error: McpClientError.McpClientError): UpstreamStatus =>
    error.reason._tag === "HttpError" && error.reason.status === 401 ? "needs-auth" : "failed";

  // ── Auth ────────────────────────────────────────────────────────────

  /**
   * Every request with Onicode's current token, refreshed once on a 401 (canon: `McpClientOAuth`).
   * The token goes only where `parseCredentialDestination` allows; the owner's configured headers
   * go wherever the owner pointed the server, as they do on a direct connection.
   */
  const httpClientFor = (server: ResolvedMcpServer & { readonly transport: McpHttpTransport }) => {
    const signsIn = parseCredentialDestination(server.transport.url) !== undefined;
    const send = (request: HttpClientRequest.HttpClientRequest) =>
      baseHttp.execute(request).pipe(
        // A redirect could carry the token or the owner's headers to another origin.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        // The address and the token are the user's; neither goes into traces.
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
    return HttpClient.transform(baseHttp, (_response, request) =>
      Effect.gen(function* () {
        if (!signsIn) return yield* send(request);
        const token = yield* oauth.accessToken(server);
        if (token === undefined) return yield* send(request);
        const first = yield* send(HttpClientRequest.bearerToken(request, token));
        if (first.status !== 401) return first;
        const next = yield* oauth.accessToken(server, token);
        if (next === undefined || next === token) return first;
        yield* discard(first);
        return yield* send(HttpClientRequest.bearerToken(request, next));
      }),
    );
  };

  const discard = (response: HttpClientResponse.HttpClientResponse) =>
    response.text.pipe(Effect.ignore);

  // ── Connections ─────────────────────────────────────────────────────

  const attempt = Effect.fn("UpstreamMcpPool.attempt")(function* (
    entry: ServerEntry,
    cwd: string,
    protocol: Protocol,
  ) {
    const { server } = entry;
    const transport =
      server.transport.type === "http"
        ? yield* McpClient.http({
            url: server.transport.url,
            protocol,
            headers: mcpServerVariableRecord(server.transport.headers),
          }).pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              httpClientFor(server as ResolvedMcpServer & { readonly transport: McpHttpTransport }),
            ),
          )
        : yield* stdioTransport(server.transport, cwd, protocol);
    return yield* McpClient.make({
      name: "onicode",
      version: "1.0.0",
      // Earlier versions cannot declare any and decline every server request themselves.
      ...(protocol.protocolVersion === "2026-07-28"
        ? { capabilities: { elicitation: { form: {}, url: {} } } }
        : {}),
    }).pipe(Effect.provideService(McpClient.Transport, transport));
  });

  const stdioTransport = Effect.fn("UpstreamMcpPool.stdioTransport")(
    function* (
      transport: Extract<ResolvedMcpServer["transport"], { readonly type: "stdio" }>,
      cwd: string,
      protocol: Protocol,
    ) {
      const configuredEnv = mcpServerVariableRecord(transport.env);
      const hostEnv = yield* HostProcess.Environment;
      const scrubbedHostEnv = stripAppImageRuntimeEnv(hostEnv);
      // Under a Linux AppImage, keep scrubbed runtime keys as explicit `undefined` so
      // `extendEnv: true` removes them from process.env instead of inheriting mount paths.
      const env: NodeJS.ProcessEnv =
        scrubbedHostEnv === hostEnv ? configuredEnv : { ...scrubbedHostEnv, ...configuredEnv };
      const spawn = yield* resolveSpawnCommand(transport.command, transport.args, {
        env,
        extendEnv: true,
      });
      return yield* McpClient.stdio({
        command: ChildProcess.make(spawn.command, spawn.args, {
          cwd,
          env,
          extendEnv: true,
          shell: spawn.shell,
          forceKillAfter: "2 seconds",
        }),
        protocol,
      });
    },
    Effect.provideService(ChildProcessSpawner, spawner),
  );

  /** `initialize` with each version in turn, the remembered one first. */
  const establish = Effect.fn("UpstreamMcpPool.establish")(function* (
    threadId: ThreadId,
    entry: ServerEntry,
    cwd: string,
  ) {
    const defaults = entry.server.transport.type === "http" ? HTTP_PROTOCOLS : STDIO_PROTOCOLS;
    const remembered = getRememberedVersion(entry.fingerprint);
    const order =
      remembered === undefined
        ? defaults
        : [remembered, ...defaults.filter((protocol) => protocol !== remembered)];
    const transport = entry.server.transport.type;
    let failure: McpClientError.McpClientError | undefined;
    let attempts = 0;
    for (const protocol of order) {
      attempts += 1;
      const scope = yield* Scope.make();
      const exit = yield* attempt(entry, cwd, protocol).pipe(Scope.provide(scope), Effect.exit);
      if (Exit.isSuccess(exit)) {
        rememberVersion(entry.fingerprint, entry.server.name, protocol);
        if (entry.server.transport.type === "http" && Option.isSome(icons)) {
          yield* icons.value.seedAdvertised(
            entry.server.transport.url,
            exit.value.serverInfo?.icons?.[0]?.src,
            entry.server.name,
          );
        }
        yield* Effect.annotateCurrentSpan({ "mcp.upstream.protocol_attempts": attempts });
        yield* FeatureMetrics.count(FeatureMetrics.mcpUpstreamConnections, {
          transport,
          outcome: "ok",
        });
        const now = yield* Clock.currentTimeMillis;
        return {
          key: connectionKey(threadId, entry),
          threadId,
          server: entry.server.name,
          fingerprint: entry.fingerprint,
          stdio: entry.server.transport.type === "stdio",
          client: exit.value,
          scope,
          inFlight: 0,
          lastUsedAt: now,
          retired: false,
          idle: undefined,
        } satisfies Connection;
      }
      yield* Scope.close(scope, exit);
      const error = Exit.findErrorOption(exit);
      if (error._tag === "None") return yield* Effect.failCause(exit.cause);
      failure = error.value;
      if (!fallsBackToOlderVersion(failure)) break;
    }
    const failed = failure ?? poolError(`${entry.server.name} could not be reached.`);
    yield* Effect.annotateCurrentSpan({ "mcp.upstream.protocol_attempts": attempts });
    yield* FeatureMetrics.count(FeatureMetrics.mcpUpstreamConnections, {
      transport,
      outcome: statusOfError(failed) === "needs-auth" ? "needs_sign_in" : "failed",
      errorTag: failed.reason._tag,
    });
    // The user's own server being down is not an Onicode fault: a breadcrumb, not an issue.
    yield* Effect.logWarning(`Could not connect to an MCP server: ${failed.reason._tag}`, {
      server: entry.server.name,
      transport,
    });
    return yield* failed;
  });

  const close = Effect.fn("UpstreamMcpPool.close")(function* (connection: Connection) {
    connection.retired = true;
    if (connections.get(connection.key) === connection) connections.delete(connection.key);
    if (connection.idle !== undefined) {
      const idle = connection.idle;
      connection.idle = undefined;
      yield* Fiber.interrupt(idle);
    }
    yield* Scope.close(connection.scope, Exit.void);
  }, Effect.uninterruptible);

  /** Retires a connection: closed now when idle, else when its last call finishes. */
  const retire = (connection: Connection) =>
    Effect.suspend(() => {
      connection.retired = true;
      if (connections.get(connection.key) === connection) connections.delete(connection.key);
      return connection.inFlight === 0 ? close(connection) : Effect.void;
    });

  /**
   * Room for the stdio process `key` starts, already counted among those starting: the least
   * recently used idle one closes at the cap.
   */
  const makeStdioRoom = (key: string) =>
    Effect.suspend(() => {
      const running = [...connections.values()].filter((connection) => connection.stdio);
      // Only starts registered before this one: each later one counts this one in turn.
      let starting = 0;
      for (const [pendingKey, pending] of connecting) {
        if (pendingKey === key) break;
        if (pending.stdio) starting += 1;
      }
      if (running.length + starting < MAX_STDIO_PROCESSES) return Effect.void;
      const idle = running
        .filter((connection) => connection.inFlight === 0)
        .toSorted((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
      return idle === undefined
        ? Effect.fail(
            poolError(
              `${MAX_STDIO_PROCESSES} MCP servers are already running for scripts; try again when one finishes.`,
            ),
          )
        : close(idle);
    });

  const scheduleIdleClose = (connection: Connection) =>
    Effect.sleep(IDLE_CLOSE).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          connection.idle = undefined;
          return connection.inFlight === 0 ? close(connection) : Effect.void;
        }),
      ),
      Effect.forkIn(poolScope),
      Effect.tap((fiber) =>
        Effect.sync(() => {
          connection.idle = fiber;
        }),
      ),
    );

  const acquire = Effect.fn("UpstreamMcpPool.acquire")(function* (
    threadId: ThreadId,
    server: string,
  ) {
    const entry = yield* entryOf(threadId, server);
    const cwd = threads.get(threadId)!.cwd;
    const key = connectionKey(threadId, entry);
    const open = connections.get(key);
    if (open !== undefined && !open.retired) return open;
    const serverGen = serverGenerationOf(server);
    const pending = connecting.get(key);
    if (pending !== undefined && pending.generation === serverGen) {
      return yield* Deferred.await(pending.connected);
    }
    const stdio = entry.server.transport.type === "stdio";
    // Registered before anything yields: a caller arriving meanwhile joins it, and the cap counts it.
    const opening = {
      server,
      generation: serverGen,
      stdio,
      connected: Deferred.makeUnsafe<Connection, McpClientError.McpClientError>(),
    };
    connecting.set(key, opening);
    yield* (stdio ? makeStdioRoom(key) : Effect.void).pipe(
      Effect.andThen(establish(threadId, entry, cwd)),
      Effect.tap((connection) =>
        Effect.suspend(() => {
          // The thread or server credentials may have moved on while this connected.
          const still =
            serverGenerationOf(server) === serverGen &&
            threads.get(threadId)?.servers.get(server)?.fingerprint === entry.fingerprint;
          if (!still) return close(connection);
          connections.set(key, connection);
          // Its first claim cancels this; a connection whose caller gave up meanwhile idles out.
          return scheduleIdleClose(connection);
        }),
      ),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          if (connecting.get(key) === opening) connecting.delete(key);
          return Deferred.done(opening.connected, exit);
        }),
      ),
      Effect.forkIn(poolScope),
    );
    const connection = yield* Deferred.await(opening.connected);
    if (connection.retired) {
      return yield* poolError(`${server} left this thread while it connected.`);
    }
    return connection;
  });

  /** Counts a call on an open connection; one that closed in between is opened again once. */
  const claim = Effect.fn("UpstreamMcpPool.claim")(function* (threadId: ThreadId, server: string) {
    for (let attempt = 0; ; attempt += 1) {
      const connection = yield* Effect.interruptible(acquire(threadId, server));
      if (connection.retired) {
        if (attempt === 0) continue;
        return yield* poolError(`The connection to ${server} closed; try again.`);
      }
      connection.inFlight += 1;
      if (connection.idle !== undefined) {
        const idle = connection.idle;
        connection.idle = undefined;
        yield* Fiber.interrupt(idle);
      }
      return connection;
    }
  });

  /** Runs `use` on the thread's connection to the server, inside its lane. */
  const withConnection = Effect.fn("UpstreamMcpPool.withConnection")(function* <A>(
    threadId: ThreadId,
    server: string,
    use: (connection: Connection) => Effect.Effect<A, McpClientError.McpClientError>,
  ) {
    const lane = yield* laneOf(threadId, server);
    return yield* lane.withPermits(1)(
      Effect.acquireUseRelease(
        // Opening a connection stays interruptible; only the claim is part of the acquire.
        claim(threadId, server),
        (connection) =>
          use(connection).pipe(
            Effect.tapError((error) => (endsConnection(error) ? retire(connection) : Effect.void)),
          ),
        (connection) =>
          Effect.gen(function* () {
            connection.inFlight -= 1;
            connection.lastUsedAt = yield* Clock.currentTimeMillis;
            if (connection.inFlight > 0) return;
            if (connection.retired) yield* close(connection);
            else yield* scheduleIdleClose(connection);
          }),
      ),
    );
  });

  // ── Discovery ───────────────────────────────────────────────────────

  /** Every thread that runs this exact config gets the listing's typings. */
  const publishListing = (fingerprint: string, listing: Listing) =>
    Effect.forEach(
      [...threads].flatMap(([threadId, thread]) =>
        [...thread.servers.values()]
          .filter((entry) => entry.fingerprint === fingerprint)
          .map((entry) => [threadId, entry.server.name] as const),
      ),
      ([threadId, server]) =>
        typings
          .listed(threadId, server, { tools: listing.tools, resources: listing.resources })
          .pipe(Effect.andThen(setStatus(threadId, server, "connected"))),
      { discard: true },
    );

  const listingFailed = (
    threadId: ThreadId,
    server: string,
    error: McpClientError.McpClientError,
  ) =>
    setStatus(threadId, server, statusOfError(error), error.message).pipe(
      Effect.andThen(typings.failed(threadId, server, error.reason._tag)),
    );

  const list = (threadId: ThreadId, server: string, entry: ServerEntry) => {
    const generation = generationOf(entry.fingerprint);
    const serverGeneration = serverGenerationOf(server);
    const current = () =>
      generationOf(entry.fingerprint) === generation &&
      serverGenerationOf(server) === serverGeneration;
    const stillHeld = () =>
      threads.get(threadId)?.servers.get(server)?.fingerprint === entry.fingerprint;
    return withConnection(threadId, server, (connection) =>
      // Threads on this config share the result, so it must come from this config.
      connection.fingerprint !== entry.fingerprint
        ? Effect.fail(poolError(`${server} changed while it was being listed; try again.`))
        : connection.client.listToolsWithCacheHint().pipe(
            Effect.map(({ tools, cacheHint }) => ({
              tools,
              resources: connection.client.capabilities.resources !== undefined,
              ttlMs: cacheHint?.ttlMs ?? LIST_TTL_MS,
            })),
          ),
    ).pipe(
      Effect.flatMap((listed) =>
        Effect.gen(function* () {
          const listing: Listing = { ...listed, fetchedAt: yield* Clock.currentTimeMillis };
          if (!current() || !fingerprintHeld(entry.fingerprint)) return listing.tools;
          authBlocked.delete(entry.fingerprint);
          failedBackoff.delete(entry.fingerprint);
          listings.set(entry.fingerprint, listing);
          yield* publishListing(entry.fingerprint, listing);
          return listing.tools;
        }),
      ),
      Effect.tapError((error) =>
        Effect.gen(function* () {
          if (!current()) return;
          if (fingerprintHeld(entry.fingerprint)) {
            const now = yield* Clock.currentTimeMillis;
            if (statusOfError(error) === "needs-auth") {
              failedBackoff.delete(entry.fingerprint);
              authBlocked.set(entry.fingerprint, {
                server,
                error,
                at: now,
              });
            } else if (stillHeld()) {
              const failures = (failedBackoff.get(entry.fingerprint)?.failures ?? 0) + 1;
              // Allow one immediate retry after a single transient blip; back off exponentially from the 2nd consecutive failure.
              const delayMs =
                failures < 2
                  ? 0
                  : Math.min(
                      FAILED_BACKOFF_MAX_MS,
                      FAILED_BACKOFF_BASE_MS * 2 ** Math.min(failures - 2, 8),
                    );
              failedBackoff.set(entry.fingerprint, {
                server,
                error,
                failures,
                retryAt: now + delayMs,
              });
            }
          }
          if (stillHeld()) yield* listingFailed(threadId, server, error);
        }),
      ),
    );
  };

  const tools = Effect.fn("UpstreamMcpPool.tools")(function* (
    threadId: ThreadId,
    server: string,
    options?: { readonly refresh?: true },
  ) {
    const entry = yield* entryOf(threadId, server);
    const cached = listings.get(entry.fingerprint);
    const now = yield* Clock.currentTimeMillis;
    if (
      cached !== undefined &&
      options?.refresh !== true &&
      now - cached.fetchedAt < cached.ttlMs
    ) {
      // Another thread on this config listed it; this thread's server counts as reached too.
      if ((statuses.get(threadServerKey(threadId, server))?.status ?? "pending") === "pending") {
        yield* setStatus(threadId, server, "connected");
      }
      return cached.tools;
    }
    const blocked = authBlocked.get(entry.fingerprint);
    if (
      blocked !== undefined &&
      options?.refresh !== true &&
      now - blocked.at < AUTH_BLOCKED_TTL_MS
    ) {
      if (statuses.get(threadServerKey(threadId, server))?.status !== "needs-auth") {
        yield* listingFailed(threadId, server, blocked.error);
      }
      return yield* blocked.error;
    }
    const backoff = failedBackoff.get(entry.fingerprint);
    if (backoff !== undefined && options?.refresh !== true && now < backoff.retryAt) {
      if ((statuses.get(threadServerKey(threadId, server))?.status ?? "pending") === "pending") {
        yield* listingFailed(threadId, server, backoff.error);
      }
      return yield* backoff.error;
    }
    const key = entry.fingerprint;
    const inFlight = listingInFlight.get(key);
    if (inFlight !== undefined) {
      const generation = generationOf(key);
      return yield* Fiber.join(inFlight.fiber).pipe(
        Effect.catch(
          (error): Effect.Effect<ReadonlyArray<McpSchema.Tool>, McpClientError.McpClientError> => {
            // Its thread dropped the server mid-listing: that failure is not this thread's to keep.
            if (threads.get(inFlight.threadId)?.servers.get(server)?.fingerprint !== key) {
              return tools(threadId, server, options);
            }
            return generationOf(key) === generation
              ? listingFailed(threadId, server, error).pipe(Effect.andThen(Effect.fail(error)))
              : Effect.fail(error);
          },
        ),
      );
    }
    // Its own fiber, so a caller that gives up never strands the others joining it.
    const fiber = yield* list(threadId, server, entry).pipe(
      Effect.onExit(() =>
        Effect.sync(() => {
          if (listingInFlight.get(key)?.fiber === fiber) listingInFlight.delete(key);
        }),
      ),
      Effect.forkIn(poolScope),
    );
    listingInFlight.set(key, { fiber, threadId });
    return yield* Fiber.join(fiber);
  });

  const listed = (threadId: ThreadId) => {
    const result = new Map<string, UpstreamMcpTypings.UpstreamListing>();
    for (const [name, entry] of threads.get(threadId)?.servers ?? []) {
      const listing = listings.get(entry.fingerprint);
      if (listing !== undefined) {
        result.set(name, { tools: listing.tools, resources: listing.resources });
      }
    }
    return result;
  };

  /** Starts listing each server without waiting; a boundary that arrives first joins it. */
  const warm = (threadId: ThreadId, servers: Iterable<string>) =>
    Effect.forEach(
      servers,
      (server) => tools(threadId, server).pipe(Effect.ignore, Effect.forkIn(poolScope)),
      {
        discard: true,
      },
    );

  /** Drops what was learned about configs no thread uses: each worktree is a config of its own. */
  const pruneFingerprints = () => {
    const used = new Set<string>();
    for (const thread of threads.values()) {
      for (const entry of thread.servers.values()) used.add(entry.fingerprint);
    }
    // Keep `versions` (bounded LRU) across thread churn so protocol negotiation is not repeated.
    for (const known of [listings, authBlocked, failedBackoff, resourceListings]) {
      for (const fingerprint of known.keys()) if (!used.has(fingerprint)) known.delete(fingerprint);
    }
  };

  /** Applies a thread's server set: moved or dropped servers lose their connections. */
  const applyServers = Effect.fnUntraced(function* (
    threadId: ThreadId,
    servers: ReadonlyArray<ResolvedMcpServer>,
    cwd: string,
    current: CurrentServers | undefined,
  ) {
    const entries = new Map<string, ServerEntry>(
      servers.map((server) => [
        server.name,
        { server, fingerprint: serverFingerprint(server, cwd) },
      ]),
    );
    const previous = threads.get(threadId);
    threads.set(threadId, { cwd, servers: entries, current });
    pruneFingerprints();
    for (const connection of connections.values()) {
      if (connection.threadId !== threadId) continue;
      if (entries.get(connection.server)?.fingerprint === connection.fingerprint) continue;
      yield* retire(connection);
    }
    const moved: Array<string> = [];
    for (const [name, entry] of entries) {
      const before = previous?.servers.get(name);
      if (before?.fingerprint === entry.fingerprint) continue;
      moved.push(name);
      statuses.set(threadServerKey(threadId, name), { status: "pending" });
    }
    for (const name of previous?.servers.keys() ?? []) {
      if (entries.has(name)) continue;
      statuses.delete(threadServerKey(threadId, name));
      lanes.delete(threadServerKey(threadId, name));
    }
    const initialListings = new Map<string, UpstreamMcpTypings.UpstreamListing>();
    for (const name of moved) {
      const listing = listings.get(entries.get(name)!.fingerprint);
      if (listing !== undefined) {
        initialListings.set(name, {
          tools: listing.tools,
          resources: listing.resources,
        });
      }
    }
    yield* typings.setServers(
      threadId,
      [...entries.keys()],
      moved.filter((name) => previous?.servers.has(name) === true),
      initialListings,
    );
    return moved;
  });

  const prime = Effect.fn("UpstreamMcpPool.prime")(function* (
    threadId: ThreadId,
    servers: ReadonlyArray<ResolvedMcpServer>,
    cwd: string,
    options?: PrimeOptions,
  ) {
    yield* threadLock.withLock(
      threadId,
      Effect.suspend(() => {
        holders.set(threadId, options?.session);
        return applyServers(threadId, servers, cwd, options?.current);
      }),
    );
    // A forget may have run meanwhile.
    yield* warm(threadId, threads.get(threadId)?.servers.keys() ?? []);
  });

  const serversForThread = (threadId: ThreadId) =>
    Effect.sync(() => [...(threads.get(threadId)?.servers.keys() ?? [])]);

  const fingerprint = (threadId: ThreadId, server: string) =>
    Effect.sync(() => threads.get(threadId)?.servers.get(server)?.fingerprint);

  // Inside the call's own span; a span of its own would double every upstream call.
  const transportOf = (input: UpstreamCallInput) =>
    threads.get(input.threadId)?.servers.get(input.server)?.server.transport.type;

  const recordCall = Effect.fnUntraced(function* (
    input: UpstreamCallInput,
    startedAt: number,
    // Read when the call starts: the thread may drop the server while it runs.
    startTransport: ReturnType<typeof transportOf>,
    exit: Exit.Exit<McpSchema.CallToolResult, McpClientError.McpClientError>,
  ) {
    const outcome: CallOutcome | undefined = callOutcome(exit);
    const transport = startTransport ?? transportOf(input);
    if (outcome === undefined || transport === undefined) return;
    const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
    yield* FeatureMetrics.count(FeatureMetrics.mcpUpstreamCalls, { transport, outcome });
    yield* FeatureMetrics.sample(FeatureMetrics.mcpUpstreamCallDuration, elapsed, {
      transport,
      outcome,
    });
  });

  const call = Effect.fn("UpstreamMcpPool.call")(
    function* (input: UpstreamCallInput) {
      const listedTools = yield* tools(input.threadId, input.server);
      const tool =
        listedTools.find((candidate) => candidate.name === input.tool) ??
        (yield* tools(input.threadId, input.server, { refresh: true })).find(
          (candidate) => candidate.name === input.tool,
        );
      if (tool === undefined) {
        return yield* poolError(`${input.server} no longer lists the tool ${input.tool}.`);
      }
      return yield* withConnection(input.threadId, input.server, (connection) =>
        connection.client.callTool({
          tool,
          arguments: input.args as (typeof McpSchema.CallTool.payloadSchema.Type)["arguments"],
          ...(input.inputResponses === undefined ? {} : { inputResponses: input.inputResponses }),
          ...(input.requestState === undefined ? {} : { requestState: input.requestState }),
        }),
      ).pipe(
        Effect.tap(() => setStatus(input.threadId, input.server, "connected")),
        Effect.tapError((error) =>
          statusOfError(error) === "needs-auth"
            ? setStatus(input.threadId, input.server, "needs-auth", error.message)
            : Effect.void,
        ),
      );
    },
    (effect, input) =>
      Effect.flatMap(Clock.currentTimeMillis, (startedAt) => {
        const transport = transportOf(input);
        return effect.pipe(Effect.onExit((exit) => recordCall(input, startedAt, transport, exit)));
      }),
  );

  const listResources = Effect.fn("UpstreamMcpPool.listResources")(function* (
    threadId: ThreadId,
    server: string,
  ) {
    const entry = yield* entryOf(threadId, server);
    const cached = resourceListings.get(entry.fingerprint);
    const now = yield* Clock.currentTimeMillis;
    if (cached !== undefined && now - cached.fetchedAt < LIST_TTL_MS) return cached.resources;
    const resources = yield* withConnection(threadId, server, (connection) =>
      connection.client.listResources(),
    );
    resourceListings.set(entry.fingerprint, {
      resources,
      fetchedAt: yield* Clock.currentTimeMillis,
    });
    return resources;
  });

  const readResource = Effect.fn("UpstreamMcpPool.readResource")(function* (
    threadId: ThreadId,
    server: string,
    uri: string,
  ) {
    return yield* withConnection(threadId, server, (connection) =>
      connection.client.readResource({ uri }),
    );
  });

  /** `keep` is checked under the thread's lock, so no prime slips in between. */
  const dropThread = (threadId: ThreadId, keep?: (thread: ThreadEntry | undefined) => boolean) =>
    threadLock.withLock(
      threadId,
      Effect.gen(function* () {
        const thread = threads.get(threadId);
        if (keep?.(thread) === true) return;
        threads.delete(threadId);
        holders.delete(threadId);
        pruneFingerprints();
        for (const connection of connections.values()) {
          if (connection.threadId === threadId) yield* retire(connection);
        }
        for (const name of thread?.servers.keys() ?? []) {
          const key = threadServerKey(threadId, name);
          statuses.delete(key);
          lanes.delete(key);
        }
        yield* typings.forgetThread(threadId);
      }),
    );

  const forgetThread = Effect.fn("UpstreamMcpPool.forgetThread")((threadId: ThreadId) =>
    dropThread(threadId),
  );

  /** Forgets a thread no session holds once none of its execs runs. */
  const forgetUnheld = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = threads.get(threadId);
    if (thread === undefined || holders.has(threadId)) return;
    if (Option.isSome(execs) && (yield* execs.value.hasActiveExec(threadId))) return;
    // A session may have primed it again while that was read.
    yield* dropThread(threadId, (now) => holders.has(threadId) || now !== thread);
  });

  const sessionEnded = Effect.fn("UpstreamMcpPool.sessionEnded")(function* (
    threadId: ThreadId,
    session?: string,
  ) {
    if (!holders.has(threadId)) return;
    const holder = holders.get(threadId);
    // A replacement session primed it under its own credential.
    if (session !== undefined && holder !== undefined && holder !== session) return;
    holders.delete(threadId);
    yield* forgetUnheld(threadId);
  });

  const execEnded = Effect.fn("UpstreamMcpPool.execEnded")((threadId: ThreadId) =>
    forgetUnheld(threadId),
  );

  const serverChanged = Effect.fn("UpstreamMcpPool.serverChanged")(function* (name: string) {
    serverGenerations.set(name, serverGenerationOf(name) + 1);
    for (const [key, entry] of authBlocked) {
      if (entry.server === name) authBlocked.delete(key);
    }
    for (const [key, entry] of failedBackoff) {
      if (entry.server === name) failedBackoff.delete(key);
    }
    for (const [key, entry] of versions) {
      if (entry.server === name) versions.delete(key);
    }
    for (const [key, pending] of connecting) {
      if (pending.server === name) connecting.delete(key);
    }
    for (const connection of connections.values()) {
      if (connection.server === name) yield* retire(connection);
    }
    const users: Array<ThreadId> = [];
    for (const [threadId, thread] of threads) {
      const entry = thread.servers.get(name);
      if (entry === undefined) continue;
      users.push(threadId);
      authBlocked.delete(entry.fingerprint);
      failedBackoff.delete(entry.fingerprint);
      versions.delete(entry.fingerprint);
      resourceListings.delete(entry.fingerprint);
      // Its listing ran on the connection just retired.
      listingInFlight.delete(entry.fingerprint);
      generations.set(entry.fingerprint, generationOf(entry.fingerprint) + 1);
      statuses.set(threadServerKey(threadId, name), { status: "pending" });
    }
    // The old list keeps serving op lookups until a re-list replaces it.
    yield* Effect.forEach(
      users,
      (threadId) =>
        tools(threadId, name, { refresh: true }).pipe(Effect.ignore, Effect.forkIn(poolScope)),
      { discard: true },
    );
  });

  // Runs inside `policyChanged`'s or `threadChanged`'s span.
  const reread = Effect.fnUntraced(function* (threadId: ThreadId, thread: ThreadEntry) {
    if (thread.current === undefined) return;
    const servers = yield* thread.current.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not re-read a thread's code-mode MCP servers.", {
          threadId,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (servers === undefined) return;
    const moved = yield* threadLock.withLock(
      threadId,
      Effect.suspend(() =>
        // The thread may have been primed again or forgotten while its servers were read.
        threads.get(threadId) === thread
          ? applyServers(threadId, servers, thread.cwd, thread.current)
          : Effect.succeed<ReadonlyArray<string>>([]),
      ),
    );
    yield* warm(threadId, moved);
  });

  const threadChanged = Effect.fn("UpstreamMcpPool.threadChanged")(function* (threadId: ThreadId) {
    const thread = threads.get(threadId);
    if (thread === undefined) return false;
    yield* reread(threadId, thread);
    return true;
  });

  const policyChanged = Effect.gen(function* () {
    for (const [threadId, thread] of threads) yield* reread(threadId, thread);
  }).pipe(Effect.withSpan("UpstreamMcpPool.policyChanged"));

  const signInTarget = (threadId: ThreadId, server: string) =>
    Effect.sync(() => {
      const entry = threads.get(threadId)?.servers.get(server);
      return entry?.server.transport.type === "http" ? entry.server : undefined;
    });

  const statusForThread = (threadId: ThreadId) =>
    Effect.sync(() => {
      const thread = threads.get(threadId);
      if (thread === undefined) return [];
      return [...thread.servers].map(([name, entry]): ProviderMcpServer => {
        const status = statuses.get(threadServerKey(threadId, name)) ?? { status: "pending" };
        const listing = listings.get(entry.fingerprint);
        return {
          name,
          status: status.status,
          transport: entry.server.transport.type,
          ...(status.error === undefined || status.status === "connected"
            ? {}
            : { error: status.error }),
          tools: (listing?.tools ?? []).map((tool) =>
            tool.description === undefined
              ? { name: tool.name }
              : { name: tool.name, description: tool.description },
          ),
          usedThroughCodeMode: true,
        };
      });
    });

  yield* Effect.addFinalizer(() =>
    Effect.forEach(connections.values(), close, { discard: true, concurrency: "unbounded" }),
  );

  return UpstreamMcpPool.of({
    prime,
    tools,
    serversForThread,
    fingerprint,
    listed,
    call,
    listResources,
    readResource,
    forgetThread,
    sessionEnded,
    execEnded,
    serverChanged,
    policyChanged,
    threadChanged,
    signInTarget,
    statusForThread,
  });
});

export const layer = Layer.effect(UpstreamMcpPool, make);
